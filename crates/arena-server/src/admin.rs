//! The admin listener placeholder: plain HTTP on a loopback address with health endpoints.
//! REST, metrics exposition and admin actions of a later slice add their routes to
//! [`router`].

use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;

use crate::admission::Admission;

/// `GET /healthz` is 200 while the process runs; `GET /readyz` is 200 while new sockets are
/// accepted and 503 while draining or shedding (writer lag).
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
