//! The admin listener: plain HTTP on a loopback address with the health endpoints and the
//! metrics exposition. REST and admin actions of slice 7b add their routes to [`router`]
//! (`Router::merge`).

use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::routing::get;

use crate::admission::Admission;

/// `GET /healthz` is 200 while the process runs; `GET /readyz` is 200 once the server has
/// recovered and started and 503 while draining or unready (the store has been failing past
/// its grace, or a core task died). Shedding alone does not make it 503 (D-32).
pub fn router(admission: Arc<Admission>) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
        .with_state(admission)
}

async fn readyz(State(admission): State<Arc<Admission>>) -> (StatusCode, &'static str) {
    if admission.is_ready() {
        (StatusCode::OK, "ready")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "not ready")
    }
}

/// Renders the Prometheus text exposition (`crate::expose::render`).
pub type Render = Arc<dyn Fn() -> String + Send + Sync>;

/// `GET /metrics`: the exposition. Merge it into [`router`]; keep the listener on loopback.
pub fn metrics_router(render: Render) -> Router {
    Router::new().route(
        "/metrics",
        get(move || {
            let render = Arc::clone(&render);
            async move {
                (
                    [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
                    render(),
                )
            }
        }),
    )
}
