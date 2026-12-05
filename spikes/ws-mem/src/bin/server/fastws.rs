//! The fastwebsockets variant. The library's `read_frame` is not cancel safe, so a socket cannot
//! `select!` between it and the outbound queue. The split halves are driven as two futures that
//! are created once and polled by the same task; the write half sits behind an async mutex
//! because the reader also writes (heartbeat answers, automatic pong and close).

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;
use std::time::Duration;

use bytes::Bytes;
use fastwebsockets::upgrade::upgrade as accept;
use fastwebsockets::{Frame, OpCode, Payload, WebSocket, WebSocketError, WebSocketWrite};
use http_body_util::Empty;
use hyper::body::Incoming;
use hyper::{Request, Response};
use tokio::io::{WriteHalf, split};
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::App;
use crate::counters::Counters;

const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MESSAGE: usize = 2048;

type Io = hyper_util::rt::TokioIo<hyper::upgrade::Upgraded>;
type Writer = Mutex<WebSocketWrite<WriteHalf<Io>>>;

/// hyper service for `fastws`: validates the upgrade request and runs the socket task.
pub async fn upgrade(
    app: Arc<App>,
    mut req: Request<Incoming>,
) -> Result<Response<Empty<Bytes>>, WebSocketError> {
    let (response, upgraded) = accept(&mut req)?;
    tokio::spawn(async move {
        if let Ok(ws) = upgraded.await {
            run(app, ws).await;
        }
    });
    Ok(response)
}

async fn run(app: Arc<App>, ws: WebSocket<Io>) {
    let mut reg = app.registry.register();
    Counters::inc(&app.counters.upgraded);

    let (mut rd, wr) = ws.split(split);
    rd.set_max_message_size(MAX_MESSAGE);
    let wr: Writer = Mutex::new(wr);

    let reader = async {
        let wr = &wr;
        let mut pong_or_close = |frame: Frame<'static>| async move { write(wr, frame).await };
        loop {
            let Ok(frame) = rd.read_frame(&mut pong_or_close).await else {
                break;
            };
            reg.last_seen.store(app.registry.now_s(), Relaxed);
            Counters::inc(&app.counters.frames_in);
            let answer = match frame.opcode {
                OpCode::Text if &frame.payload[..] == ws_mem::PING.as_bytes() => ws_mem::PONG,
                OpCode::Text => ws_mem::ACK,
                OpCode::Ping | OpCode::Pong => continue,
                _ => break,
            };
            if write(wr, Frame::text(Payload::Borrowed(answer.as_bytes())))
                .await
                .is_err()
            {
                break;
            }
            Counters::inc(&app.counters.frames_out);
        }
    };
    let writer = async {
        while let Some(queued) = reg.rx.recv().await {
            if write(&wr, Frame::binary(Payload::Borrowed(&queued)))
                .await
                .is_err()
            {
                break;
            }
            Counters::inc(&app.counters.frames_out);
            Counters::inc(&app.counters.delivered);
        }
    };
    tokio::pin!(reader, writer);
    tokio::select! {
        () = &mut reader => {}
        () = &mut writer => {}
    }

    app.registry.remove(reg.id);
    Counters::inc(&app.counters.closed);
}

async fn write(wr: &Writer, frame: Frame<'_>) -> Result<(), WebSocketError> {
    let mut wr = wr.lock().await;
    let sent = async {
        wr.write_frame(frame).await?;
        wr.flush().await
    };
    timeout(WRITE_TIMEOUT, sent)
        .await
        .unwrap_or(Err(WebSocketError::ConnectionClosed))
}
