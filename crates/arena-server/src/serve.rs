//! The TLS listener: accept, admit, TLS, HTTP/1.1 (`docs/ARCHITECTURE.md` §3, D-52, D-54, D-55).
//!
//! Per connection, in order: cheap admission checks on the raw address (dropped at once when
//! refused), `TCP_NODELAY`, the TLS handshake under the handshake budget, then HTTP/1.1 requests:
//!
//! | path | answer |
//! |---|---|
//! | `GET /ws` | the players' WebSocket upgrade, then [`conn::run`] (anything else on the path is a 404) |
//! | `GET /watch` | a guest WebSocket upgrade (`Admission::admit_guest`, refused with 503 and `Retry-After`), then [`conn::run_guest`]; no `Origin` check (no credentials, read only) |
//! | `/`, `/assets/*`, `/i18n/*` | the viewer (`crate::viewer`) |
//! | `/pub/v1/*` | the public read API (`crate::public`) |
//! | anything else | 404 |
//!
//! A refused upgrade (any answer but 101) frees the handshake budget and closes the connection,
//! so a keep-alive client cannot hold a handshake permit with it. A connection that serves a
//! plain request is counted against `pub.max_http_conns` (`Admission::admit_http`) until it
//! closes or upgrades; at the cap it gets 503 with `Retry-After` and is closed.
//!
//! The public routes answer `GET` and `HEAD` only (405 otherwise) and never read a body; a
//! request that carries one closes the connection after its answer. The first request head must
//! arrive within what is left of the handshake budget; the handshake permit is released when it
//! has (at the upgrade for `/ws` and `/watch`). A connection then stays open for further requests
//! while each next head arrives within [`KEEP_ALIVE`], for at most [`MAX_REQUESTS`] requests and
//! [`MAX_HTTP_LIFETIME`]; a request head is at most [`MAX_HTTP_BUF`] bytes. The upgraded sockets
//! are not bound by these.

use std::convert::Infallible;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::{FromRequestParts, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::{sleep, sleep_until, timeout};

use crate::admission::{Admission, Refusal};
use crate::conn::{self, ConnCtx, Guard};
use crate::metrics;
use crate::public::NetKey;
use crate::tls::TlsState;
use crate::wire::MAX_FRAME_BYTES;

/// The players' upgrade path.
pub const WS_PATH: &str = "/ws";
/// The guests' upgrade path.
pub const WATCH_PATH: &str = "/watch";
/// HTTP request head cap (hyper's minimum).
pub const MAX_HTTP_BUF: usize = 8192;
/// Inbound read buffer of a WebSocket (default is 128 KiB).
const READ_BUFFER: usize = 4096;
/// After an answer the next request head must be complete within this.
pub const KEEP_ALIVE: Duration = Duration::from_secs(15);
/// Requests one connection may send; the last answer closes it.
pub const MAX_REQUESTS: u32 = 100;
/// A connection that has not upgraded is asked to close after this long, and dropped
/// [`CLOSE_GRACE`] later (a client that stops reading an answer holds nothing for ever).
pub const MAX_HTTP_LIFETIME: Duration = Duration::from_secs(120);
const CLOSE_GRACE: Duration = Duration::from_secs(5);

/// What the accept loop and every connection task share.
pub struct ServeState {
    pub ctx: Arc<ConnCtx>,
    pub tls: Arc<TlsState>,
    pub allowed_origins: Vec<String>,
    /// The viewer and `/pub/v1` with a 404 fallback: every path but the two upgrades.
    pub public: Router,
}

/// Accepts connections until `stop` turns true (or its sender is dropped).
pub async fn accept_loop(
    listener: TcpListener,
    state: Arc<ServeState>,
    mut stop: watch::Receiver<bool>,
) {
    let metrics = &state.ctx.metrics;
    loop {
        let accepted = tokio::select! {
            _ = stop.wait_for(|stopping| *stopping) => return,
            accepted = listener.accept() => accepted,
        };
        let (tcp, peer) = match accepted {
            Ok(pair) => pair,
            Err(_) => {
                // EMFILE or ENFILE: the fd limit is the cap; back off instead of spinning.
                metrics::inc(&metrics.accept_errors_total);
                sleep(Duration::from_millis(5)).await;
                continue;
            }
        };
        metrics::inc(&metrics.accepted_total);
        match state.ctx.admission.admit(peer.ip()) {
            Ok(admitted) => {
                let guard = Guard::new(admitted, Arc::clone(metrics));
                tokio::spawn(connection(Arc::clone(&state), tcp, guard));
            }
            Err(why) => {
                metrics.refused(why);
                drop(tcp);
            }
        }
    }
}

/// One HTTP connection: its admission slot (taken by an upgrade), its network and its count of
/// requests.
struct HttpConn {
    slot: Mutex<Option<Guard>>,
    net: u64,
    requests: AtomicU32,
}

impl HttpConn {
    fn take(&self) -> Option<Guard> {
        self.slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }

    fn put_back(&self, guard: Guard) {
        *self.slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(guard);
    }

    /// A plain request was read, or an upgrade refused: the handshake budget is free again.
    fn finish_handshake(&self) {
        if let Some(guard) = self
            .slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
        {
            guard.finish_handshake();
        }
    }

    /// A plain request was read: count the connection against `pub.max_http_conns`.
    fn admit_http(&self, admission: &Admission) -> Result<(), Refusal> {
        match self
            .slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
        {
            Some(guard) => guard.admit_http(admission),
            None => Ok(()),
        }
    }
}

async fn connection(state: Arc<ServeState>, tcp: TcpStream, guard: Guard) {
    let metrics = &state.ctx.metrics;
    if tcp.set_nodelay(true).is_err() {
        return;
    }
    let started = Instant::now();
    let budget = state.ctx.limits.handshake_timeout();
    let Ok(Ok(tls)) = timeout(budget, state.tls.acceptor().accept(tcp)).await else {
        metrics::inc(&metrics.tls_failed_total);
        return;
    };
    let conn = Arc::new(HttpConn {
        net: guard.net(),
        slot: Mutex::new(Some(guard)),
        requests: AtomicU32::new(0),
    });
    let service = service_fn({
        let state = Arc::clone(&state);
        let conn = Arc::clone(&conn);
        move |req| {
            let state = Arc::clone(&state);
            let conn = Arc::clone(&conn);
            async move { Ok::<_, Infallible>(handle(&state, &conn, req).await) }
        }
    });
    let http = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(KEEP_ALIVE)
        .keep_alive(true)
        .max_buf_size(MAX_HTTP_BUF)
        .serve_connection(TokioIo::new(tls), service)
        .with_upgrades();
    tokio::pin!(http);
    let first_head = sleep_until((started + budget).into());
    tokio::pin!(first_head);
    let end = sleep(MAX_HTTP_LIFETIME);
    tokio::pin!(end);
    let mut first_seen = false;
    let mut closing = false;
    let served = loop {
        tokio::select! {
            served = http.as_mut() => break served,
            () = &mut first_head, if !first_seen => {
                if conn.requests.load(Ordering::Relaxed) == 0 {
                    // No complete request within the handshake budget.
                    metrics::inc(&metrics.http_failed_total);
                    return;
                }
                first_seen = true;
            }
            () = &mut end => {
                if closing {
                    return;
                }
                closing = true;
                http.as_mut().graceful_shutdown();
                end.as_mut().reset(tokio::time::Instant::now() + CLOSE_GRACE);
            }
        }
    };
    if served.is_err() {
        metrics::inc(&metrics.http_failed_total);
    }
}

/// Routes one request; see the module docs.
async fn handle(state: &ServeState, conn: &HttpConn, req: Request<Incoming>) -> Response {
    let count = conn
        .requests
        .fetch_add(1, Ordering::Relaxed)
        .saturating_add(1);
    let mut response = match req.uri().path() {
        WS_PATH => upgrade(state, conn, req).await,
        WATCH_PATH => watch_upgrade(state, conn, req).await,
        _ => return plain(state, conn, count, req).await,
    };
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        conn.finish_handshake();
        close_after(&mut response);
    }
    response
}

/// A request on the viewer or `/pub/v1` (or a 404).
async fn plain(
    state: &ServeState,
    conn: &HttpConn,
    count: u32,
    mut req: Request<Incoming>,
) -> Response {
    conn.finish_handshake();
    if let Err(why) = conn.admit_http(&state.ctx.admission) {
        state.ctx.metrics.refused(why);
        return unavailable(state.ctx.limits.retry_after_s);
    }
    let close = count >= MAX_REQUESTS || has_body(req.headers());
    req.extensions_mut().insert(NetKey(conn.net));
    let Ok(mut response) = TowerToHyperService::new(state.public.clone())
        .call(req)
        .await;
    if close {
        close_after(&mut response);
    }
    response
}

/// The connection closes once `response` is written.
fn close_after(response: &mut Response) {
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
}

/// 503 with `Retry-After`; the connection closes after it.
fn unavailable(retry_after_s: u32) -> Response {
    let mut response = StatusCode::SERVICE_UNAVAILABLE.into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after_s));
    close_after(&mut response);
    response
}

/// A request that announces a body: it is never read, so the connection cannot carry another
/// request after it.
fn has_body(headers: &HeaderMap) -> bool {
    headers.contains_key(header::TRANSFER_ENCODING)
        || headers
            .get(header::CONTENT_LENGTH)
            .is_some_and(|v| v.as_bytes() != b"0")
}

/// True when no allow list is configured, the request has no `Origin` (a bot or native app), or
/// the origin is listed.
fn origin_allowed(allowed: &[String], headers: &HeaderMap) -> bool {
    if allowed.is_empty() {
        return true;
    }
    match headers.get(header::ORIGIN) {
        None => true,
        Some(origin) => allowed.iter().any(|a| a.as_bytes() == origin.as_bytes()),
    }
}

async fn upgrade(state: &ServeState, conn: &HttpConn, req: Request<Incoming>) -> Response {
    if req.method() != Method::GET {
        return StatusCode::NOT_FOUND.into_response();
    }
    if !origin_allowed(&state.allowed_origins, req.headers()) {
        state.ctx.metrics.refused(Refusal::Origin);
        return StatusCode::FORBIDDEN.into_response();
    }
    let (mut parts, _body) = req.into_parts();
    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };
    let Some(mut guard) = conn.take() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    guard.end_http();
    let ctx = Arc::clone(&state.ctx);
    configure(ws, &ctx).on_upgrade(move |socket| conn::run(ctx, socket, guard))
}

/// `GET /watch`: a guest socket, counted against the guest caps before the upgrade.
async fn watch_upgrade(state: &ServeState, conn: &HttpConn, req: Request<Incoming>) -> Response {
    if req.method() != Method::GET {
        let mut response = StatusCode::METHOD_NOT_ALLOWED.into_response();
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("GET"));
        return response;
    }
    let (mut parts, _body) = req.into_parts();
    let ws = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(ws) => ws,
        Err(rejection) => return rejection.into_response(),
    };
    let Some(mut guard) = conn.take() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let ctx = Arc::clone(&state.ctx);
    if let Err(why) = guard.admit_guest(&ctx.admission) {
        ctx.metrics.refused(why);
        conn.put_back(guard);
        return unavailable(ctx.limits.retry_after_s);
    }
    guard.end_http();
    configure(ws, &ctx).on_upgrade(move |socket| conn::run_guest(ctx, socket, guard))
}

/// The socket limits of every upgrade.
fn configure(ws: WebSocketUpgrade, ctx: &ConnCtx) -> WebSocketUpgrade {
    ws.read_buffer_size(READ_BUFFER)
        .write_buffer_size(0)
        .max_write_buffer_size(ctx.limits.write_buffer_cap)
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(origin: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        if let Some(o) = origin {
            h.insert(header::ORIGIN, HeaderValue::from_str(o).unwrap());
        }
        h
    }

    #[test]
    fn origin_rules() {
        let none: Vec<String> = Vec::new();
        assert!(origin_allowed(
            &none,
            &headers(Some("https://evil.example"))
        ));
        let list = vec!["https://chess.example".to_owned()];
        assert!(origin_allowed(
            &list,
            &headers(Some("https://chess.example"))
        ));
        assert!(!origin_allowed(
            &list,
            &headers(Some("https://chess.example.evil"))
        ));
        assert!(!origin_allowed(
            &list,
            &headers(Some("https://evil.example"))
        ));
        assert!(origin_allowed(&list, &headers(None)), "bots send no Origin");
    }
}
