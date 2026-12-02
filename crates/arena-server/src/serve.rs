//! The WebSocket listener: accept, admit, TLS, HTTP/1.1 upgrade (`docs/ARCHITECTURE.md` §3).
//!
//! Per connection, in order: cheap admission checks on the raw address (dropped at once when
//! refused), `TCP_NODELAY`, the TLS handshake under the handshake budget, an HTTP/1.1 request
//! that must be `GET /ws` with a valid upgrade, then [`conn::run`]. The handshake permit is
//! released when the upgrade is done. One path, one method; everything else is a 404.

use std::convert::Infallible;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::extract::{FromRequestParts, WebSocketUpgrade};
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};

use crate::admission::Refusal;
use crate::conn::{self, ConnCtx, Guard};
use crate::metrics;
use crate::tls::TlsState;
use crate::wire::MAX_FRAME_BYTES;

/// The only path that upgrades.
pub const WS_PATH: &str = "/ws";
/// HTTP request head cap (hyper's minimum).
const MAX_HTTP_BUF: usize = 8192;
/// Inbound read buffer of a WebSocket (default is 128 KiB).
const READ_BUFFER: usize = 4096;

/// What the accept loop and every connection task share.
pub struct ServeState {
    pub ctx: Arc<ConnCtx>,
    pub tls: Arc<TlsState>,
    pub allowed_origins: Vec<String>,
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
    let remaining = budget
        .saturating_sub(started.elapsed())
        .max(Duration::from_millis(1));
    let slot = Arc::new(Mutex::new(Some(guard)));
    let service = service_fn({
        let state = Arc::clone(&state);
        let slot = Arc::clone(&slot);
        move |req| {
            let state = Arc::clone(&state);
            let slot = Arc::clone(&slot);
            async move { Ok::<_, Infallible>(upgrade(&state, &slot, req).await) }
        }
    });
    let served = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(remaining)
        .keep_alive(false)
        .max_buf_size(MAX_HTTP_BUF)
        .serve_connection(TokioIo::new(tls), service)
        .with_upgrades()
        .await;
    if served.is_err() {
        metrics::inc(&metrics.http_failed_total);
    }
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

async fn upgrade(
    state: &ServeState,
    slot: &Mutex<Option<Guard>>,
    req: Request<Incoming>,
) -> Response {
    if req.method() != Method::GET || req.uri().path() != WS_PATH {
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
    let Some(guard) = slot.lock().unwrap_or_else(PoisonError::into_inner).take() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let ctx = Arc::clone(&state.ctx);
    ws.read_buffer_size(READ_BUFFER)
        .write_buffer_size(0)
        .max_write_buffer_size(ctx.limits.write_buffer_cap)
        .max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| conn::run(ctx, socket, guard))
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
