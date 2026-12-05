use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::routing::get;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;

use crate::args::Variant;
use crate::counters::Counters;
use crate::{App, fastws, socket};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

/// Accepts TCP connections and hands each to its own task (TLS, HTTP/1.1 upgrade, WebSocket).
pub async fn accept_loop(listener: TcpListener, app: Arc<App>, acceptor: TlsAcceptor) {
    let router = Router::new()
        .route("/ws", get(socket::upgrade))
        .with_state(Arc::clone(&app));
    loop {
        let tcp = match listener.accept().await {
            Ok((tcp, _)) => tcp,
            Err(_) => {
                // EMFILE or ENFILE: the fd limit is the cap; back off instead of spinning.
                Counters::inc(&app.counters.accept_errors);
                sleep(Duration::from_millis(5)).await;
                continue;
            }
        };
        Counters::inc(&app.counters.accepted);
        tokio::spawn(connection(
            Arc::clone(&app),
            acceptor.clone(),
            router.clone(),
            tcp,
        ));
    }
}

async fn connection(app: Arc<App>, acceptor: TlsAcceptor, router: Router, tcp: TcpStream) {
    if tcp.set_nodelay(true).is_err() {
        return;
    }
    let Ok(Ok(tls)) = timeout(HANDSHAKE_TIMEOUT, acceptor.accept(tcp)).await else {
        Counters::inc(&app.counters.tls_failed);
        return;
    };
    Counters::inc(&app.counters.tls_done);

    let io = TokioIo::new(tls);
    let http = http1::Builder::new();
    let served = match app.args.variant {
        Variant::AxumTuned | Variant::AxumDefault => {
            http.serve_connection(io, TowerToHyperService::new(router))
                .with_upgrades()
                .await
        }
        Variant::Fastws => {
            let service = service_fn({
                let app = Arc::clone(&app);
                move |req| fastws::upgrade(Arc::clone(&app), req)
            });
            http.serve_connection(io, service).with_upgrades().await
        }
    };
    if served.is_err() {
        Counters::inc(&app.counters.http_failed);
    }
}
