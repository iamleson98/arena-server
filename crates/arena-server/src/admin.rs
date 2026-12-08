//! The admin listener: plain HTTP on a loopback address with the health endpoints, the metrics
//! exposition and, when `api.key_file` is set, the portal's REST API (`crate::rest`).
//! [`app`] assembles them.

use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::routing::get;

use crate::admission::Admission;
use crate::config::Config;
use crate::public::BoardRules;
use crate::rest::{self, ApiKey, RestDeps};
use crate::season_task::Seasons;
use crate::startup::Running;

/// `GET /healthz` is 200 while the process runs; `GET /readyz` is 200 once the server has
/// recovered and started and 503 while draining or unready (the store has been failing past
/// its grace, or a core task died). Shedding alone does not make it 503 (D-32).
pub fn router(admission: Arc<Admission>) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
        .with_state(admission)
}

/// Everything the admin listener serves: health, metrics, and `/api/v1` when there is an API
/// key and a store (the in-memory journal has no REST API). The REST API's default read
/// concurrency is what the archive answer and the public API leave of `store.readers`.
pub fn app(running: &Running, config: &Config, key: Option<ApiKey>) -> Router {
    let base = router(Arc::clone(&running.server.ctx.admission))
        .merge(metrics_router(running.metrics_renderer()));
    match (key, running.reader.clone(), running.bans.clone()) {
        (Some(key), Some(reader), Some(bans)) => base.merge(rest::router(RestDeps {
            ctx: Arc::clone(&running.server.ctx),
            reader,
            live: Arc::clone(&running.live),
            lobby: Arc::clone(&running.lobby_stats),
            shards: running.server.journals(),
            key,
            cfg: config.api.clone(),
            readers: config
                .store
                .readers
                .saturating_sub(u32::try_from(config.archive_answer.permits).unwrap_or(u32::MAX))
                .saturating_sub(u32::try_from(config.public.read_concurrency).unwrap_or(u32::MAX))
                .max(1),
            seasons: running
                .server
                .public()
                .map_or_else(|| Arc::new(Seasons::default()), |p| Arc::clone(p.seasons())),
            board: BoardRules::from_config(&config.public),
            bans,
        })),
        _ => base,
    }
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
