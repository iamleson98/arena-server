use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use tokio::time::timeout;

use crate::counters::Counters;
use crate::{App, args::Variant};

/// A write that cannot finish in this time closes the socket (ARCHITECTURE section 3).
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Per-message and per-frame limit (ARCHITECTURE section 3).
const MAX_FRAME: usize = 2048;

/// `GET /ws`: upgrade with either the ARCHITECTURE socket configuration or the library defaults.
pub async fn upgrade(State(app): State<Arc<App>>, ws: WebSocketUpgrade) -> Response {
    let ws = if app.args.variant == Variant::AxumTuned {
        ws.read_buffer_size(4 * 1024)
            .write_buffer_size(0)
            .max_write_buffer_size(64 * 1024)
            .max_message_size(MAX_FRAME)
            .max_frame_size(MAX_FRAME)
    } else {
        ws
    };
    ws.on_upgrade(move |socket| run(app, socket))
}

/// One task per socket: answers heartbeats and moves, writes queued fan-out frames, refreshes
/// `last_seen` on every inbound frame. It ends when the peer closes, a write fails or times out,
/// or the registry drops the queue (sweeper, queue full).
async fn run(app: Arc<App>, mut ws: WebSocket) {
    let mut reg = app.registry.register();
    Counters::inc(&app.counters.upgraded);
    loop {
        tokio::select! {
            inbound = ws.recv() => {
                let Some(Ok(msg)) = inbound else { break };
                reg.last_seen.store(app.registry.now_s(), Relaxed);
                Counters::inc(&app.counters.frames_in);
                let answer = match msg {
                    Message::Text(text) if text.as_str() == ws_mem::PING => ws_mem::PONG,
                    Message::Text(_) => ws_mem::ACK,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Binary(_) | Message::Close(_) => break,
                };
                if send(&mut ws, Message::Text(Utf8Bytes::from_static(answer))).await.is_err() {
                    break;
                }
                Counters::inc(&app.counters.frames_out);
            }
            queued = reg.rx.recv() => {
                let Some(frame) = queued else { break };
                if send(&mut ws, Message::Binary(frame)).await.is_err() {
                    break;
                }
                Counters::inc(&app.counters.frames_out);
                Counters::inc(&app.counters.delivered);
            }
        }
    }
    app.registry.remove(reg.id);
    Counters::inc(&app.counters.closed);
}

async fn send(ws: &mut WebSocket, msg: Message) -> Result<(), ()> {
    match timeout(WRITE_TIMEOUT, ws.send(msg)).await {
        Ok(Ok(())) => Ok(()),
        _ => Err(()),
    }
}
