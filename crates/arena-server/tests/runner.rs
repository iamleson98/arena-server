//! The async runner around the shard core, driven by a manual clock.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use arena_core::codec::{CreateRec, JournalRec, SnapshotRec, Status};
use arena_server::shard::{
    Action, ConnRef, ConnSink, CreateGame, Delivery, GameHandle, Input, ManualClock, MoveIn,
    MoveSpec, Notice, PlayerInit, RecoverIn, ShardConfig, ShardCore, Shared, UciBuf, run,
};
use bytes::Bytes;
use serde_json::Value;
use tokio::sync::mpsc;

const WC: ConnRef = ConnRef {
    idx: 1,
    generation: 1,
};
const BC: ConnRef = ConnRef {
    idx: 2,
    generation: 1,
};

#[derive(Clone, Default)]
struct TestSink {
    frames: Arc<Mutex<Vec<(ConnRef, Value)>>>,
    overflowed: Arc<Mutex<Vec<ConnRef>>>,
    full_for: Arc<Mutex<HashSet<ConnRef>>>,
    notices: Arc<Mutex<Vec<Notice>>>,
}

impl TestSink {
    fn kinds_for(&self, conn: ConnRef) -> Vec<String> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .filter(|(c, _)| *c == conn)
            .map(|(_, v)| v["t"].as_str().unwrap().to_owned())
            .collect()
    }

    fn handle(&self) -> GameHandle {
        self.notices
            .lock()
            .unwrap()
            .iter()
            .find_map(|n| match n {
                Notice::Created { handle, .. } => Some(*handle),
                _ => None,
            })
            .expect("game created")
    }
}

impl ConnSink for TestSink {
    fn try_send(&mut self, conn: ConnRef, frame: Bytes) -> Delivery {
        if self.full_for.lock().unwrap().contains(&conn) {
            return Delivery::Full;
        }
        let value = serde_json::from_slice(&frame).unwrap();
        self.frames.lock().unwrap().push((conn, value));
        Delivery::Sent
    }

    fn overflow(&mut self, conn: ConnRef) {
        self.overflowed.lock().unwrap().push(conn);
    }

    fn notice(&mut self, notice: Notice) {
        self.notices.lock().unwrap().push(notice);
    }
}

struct Rig {
    tx: mpsc::Sender<Input>,
    clock: ManualClock,
    sink: TestSink,
    shared: Arc<Shared>,
    task: tokio::task::JoinHandle<ShardCore>,
}

fn rig() -> Rig {
    let (tx, rx) = mpsc::channel(1024);
    let clock = ManualClock::new(0);
    let sink = TestSink::default();
    let shared = Shared::new();
    let task = tokio::spawn(run(
        ShardCore::new(ShardConfig::default()),
        rx,
        clock.clone(),
        sink.clone(),
        shared.clone(),
    ));
    Rig {
        tx,
        clock,
        sink,
        shared,
        task,
    }
}

/// Lets the runner (a task on the same single-threaded runtime) process what is queued.
async fn settle() {
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

fn create(game_id: u64, initial_cs: u32) -> Input {
    let player = |name: &str, conn| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: Some(conn),
    };
    Input::CreateGame(Box::new(CreateGame {
        header: CreateRec {
            game_id,
            white: 1,
            black: 2,
            initial_cs,
            increment_cs: 0,
            rated: true,
            perf: 1,
            start_ms: 0,
            flags: 0,
            source_id: 0,
        },
        white: player("alice", WC),
        black: player("bob", BC),
    }))
}

fn mv(conn: ConnRef, game: GameHandle, uci: &str, recv_cs: u64) -> Input {
    Input::Move(MoveIn {
        conn,
        game,
        mv: MoveSpec::Uci(UciBuf::new(uci).unwrap()),
        recv_cs,
        lag_claim_cs: None,
        server_rtt_cs: None,
        expected_v: None,
    })
}

#[tokio::test(flavor = "current_thread")]
async fn start_frames_wait_for_the_journal_commit() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    assert!(
        rig.sink.kinds_for(WC).is_empty(),
        "gated until Create is durable"
    );
    assert!(rig.sink.kinds_for(BC).is_empty());
    assert_eq!(rig.shared.journal.pending(), 1);

    let batch = rig.shared.journal.take();
    assert!(matches!(batch.records[0], JournalRec::Create(_)));
    assert_eq!(batch.mark, 1);
    settle().await;
    assert!(rig.sink.kinds_for(WC).is_empty(), "taken is not committed");
    rig.shared.journal.commit(batch.mark);
    settle().await;
    assert_eq!(rig.sink.kinds_for(WC), ["start"]);
    assert_eq!(rig.sink.kinds_for(BC), ["start"]);
    assert_eq!(rig.shared.metrics().games_created, 1);
}

#[tokio::test(flavor = "current_thread")]
async fn one_timer_fires_the_first_move_deadline() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    settle().await;
    rig.clock.advance_to(2_999);
    settle().await;
    assert_eq!(rig.sink.kinds_for(WC), ["start"]);
    rig.clock.advance_to(3_000);
    settle().await;
    assert_eq!(
        rig.sink.kinds_for(WC),
        ["start"],
        "the end waits for its End record"
    );
    let batch = rig.shared.journal.take();
    assert_eq!(batch.ended.len(), 1);
    assert!(matches!(batch.records.last(), Some(JournalRec::End(_))));
    rig.shared.journal.commit(batch.mark);
    settle().await;
    assert_eq!(rig.sink.kinds_for(WC), ["start", "end"]);
}

#[tokio::test(flavor = "current_thread")]
async fn end_durable_is_passed_on_only_after_the_end_record_commits() {
    let rig = rig();
    let durable = |sink: &TestSink| {
        sink.notices
            .lock()
            .unwrap()
            .iter()
            .filter_map(|n| match n {
                Notice::EndDurable {
                    game_id,
                    white,
                    black,
                    initial_cs,
                    increment_cs,
                    rated,
                } => Some((*game_id, *white, *black, *initial_cs, *increment_cs, *rated)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    settle().await;
    rig.clock.advance_to(3_000);
    settle().await;
    let ended = |sink: &TestSink| {
        sink.notices
            .lock()
            .unwrap()
            .iter()
            .any(|n| matches!(n, Notice::Ended { .. }))
    };
    assert!(ended(&rig.sink), "the game is decided");
    assert!(durable(&rig.sink).is_empty(), "End is not taken yet");
    let batch = rig.shared.journal.take();
    assert!(matches!(batch.records.last(), Some(JournalRec::End(_))));
    settle().await;
    assert!(durable(&rig.sink).is_empty(), "taken is not committed");
    rig.shared.journal.commit(batch.mark);
    settle().await;
    assert_eq!(durable(&rig.sink), [(1, 1, 2, 18_000, 0, true)]);
    rig.clock.advance_to(10_000);
    settle().await;
    assert_eq!(durable(&rig.sink).len(), 1, "once");
}

#[tokio::test(flavor = "current_thread")]
async fn the_live_listing_is_republished_once_a_second_and_only_after_a_change() {
    let rig = rig();
    assert!(rig.shared.live().is_empty());
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    // The Create is not committed: the first publication omits the game.
    assert!(rig.shared.live().is_empty(), "uncommitted Create is hidden");
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    settle().await;
    assert!(
        rig.shared.live().is_empty(),
        "a publication was made less than a second ago"
    );
    rig.clock.advance_to(99);
    settle().await;
    assert!(rig.shared.live().is_empty());
    rig.clock.advance_to(100);
    settle().await;
    let rows = rig.shared.live();
    assert_eq!((rows.len(), rows[0].id, rows[0].ply), (1, 1, 0));
    // A move is published at the next second, not at once; an idle second publishes nothing.
    rig.tx
        .send(mv(WC, rig.sink.handle(), "e2e4", 150))
        .await
        .unwrap();
    rig.clock.advance_to(150);
    settle().await;
    assert_eq!(rig.shared.live()[0].ply, 0);
    rig.clock.advance_to(200);
    settle().await;
    assert_eq!(rig.shared.live()[0].ply, 1);
    let before = rig.shared.live();
    rig.clock.advance_to(400);
    settle().await;
    assert!(
        Arc::ptr_eq(&before, &rig.shared.live()),
        "nothing changed: the same snapshot"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn a_game_without_sockets_is_listed_after_its_commit_on_a_quiet_shard() {
    let rig = rig();
    let player = |name: &str| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: None,
    };
    let Input::CreateGame(mut game) = create(1, 18_000) else {
        unreachable!()
    };
    (game.white, game.black) = (player("alice"), player("bob"));
    rig.tx.send(Input::CreateGame(game)).await.unwrap();
    settle().await;
    assert!(rig.shared.live().is_empty(), "the Create is not committed");
    // Nothing is gated (no socket): the commit alone must wake the runner, and no other input
    // follows.
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    rig.clock.advance_to(100);
    settle().await;
    assert_eq!(rig.shared.live().len(), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn queued_moves_are_stepped_before_the_flag_timer() {
    let rig = rig();
    rig.tx.send(create(1, 1_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    let h = rig.sink.handle();
    rig.tx.send(mv(WC, h, "e2e4", 0)).await.unwrap();
    rig.tx.send(mv(BC, h, "e7e5", 10)).await.unwrap();
    settle().await;
    // White's deadline is 10 + 1000 + 50; the flag timer fires at +5. A move stamped 1055 with a
    // lag claim is already queued when the clock passes the timer: it must win.
    let Input::Move(mut late) = mv(WC, h, "g1f3", 1_055) else {
        unreachable!()
    };
    late.lag_claim_cs = Some(50);
    late.server_rtt_cs = Some(50);
    rig.tx.send(Input::Move(late)).await.unwrap();
    rig.clock.advance_to(1_065);
    settle().await;
    let kinds = rig.sink.kinds_for(BC);
    assert_eq!(kinds, ["start", "move", "move", "move"], "{kinds:?}");
    assert_eq!(rig.shared.metrics().flags, 0);
}

#[tokio::test(flavor = "current_thread")]
async fn a_full_connection_queue_closes_the_connection_and_marks_it_gone() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    let h = rig.sink.handle();
    rig.tx.send(mv(WC, h, "e2e4", 5)).await.unwrap();
    rig.tx.send(mv(BC, h, "e7e5", 6)).await.unwrap();
    settle().await;
    rig.sink.full_for.lock().unwrap().insert(BC);
    rig.tx.send(mv(WC, h, "g1f3", 7)).await.unwrap();
    settle().await;
    assert_eq!(*rig.sink.overflowed.lock().unwrap(), [BC]);
    // The shard heard about it: white is told that black is gone.
    let frames = rig.sink.frames.lock().unwrap();
    let last_presence = frames
        .iter()
        .rfind(|(c, v)| *c == WC && v["t"] == "presence")
        .expect("presence after the overflow");
    assert_eq!(last_presence.1["d"]["b"], false);
}

#[tokio::test(flavor = "current_thread")]
async fn shutdown_snapshots_everything_and_stops_the_runner() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    rig.tx.send(create(2, 18_000)).await.unwrap();
    rig.tx.send(Input::Shutdown).await.unwrap();
    let core = rig.task.await.unwrap();
    assert!(core.is_draining());
    let batch = rig.shared.journal.take();
    let snapshots = batch
        .records
        .iter()
        .filter(|r| matches!(r, JournalRec::Snapshot(_)))
        .count();
    assert_eq!(snapshots, 2);
    drop(rig.tx);
}

#[tokio::test(flavor = "current_thread")]
async fn the_runner_stops_when_the_channel_closes_and_commands_still_work_before() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    let h = rig.sink.handle();
    rig.tx
        .send(Input::Act {
            conn: WC,
            game: h,
            action: Action::Abort,
        })
        .await
        .unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    settle().await;
    drop(rig.tx);
    let core = rig.task.await.unwrap();
    assert_eq!(core.games_in_memory(), 1, "finished but not evicted yet");
    assert_eq!(rig.sink.kinds_for(BC), ["start", "end"]);
}

/// Steps 300 queued inputs: the batch cap (256) cuts the drain short, and the move that decides
/// the flag race sits at position 290, behind the cap.
#[tokio::test(flavor = "current_thread")]
async fn timers_wait_until_the_queue_was_seen_empty_even_past_the_batch_cap() {
    let rig = rig();
    rig.tx.send(create(1, 1_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    let h = rig.sink.handle();
    rig.tx.send(mv(WC, h, "e2e4", 0)).await.unwrap();
    rig.tx.send(mv(BC, h, "e7e5", 10)).await.unwrap();
    settle().await;
    let Input::Move(mut deciding) = mv(WC, h, "g1f3", 1_055) else {
        unreachable!()
    };
    deciding.lag_claim_cs = Some(50);
    deciding.server_rtt_cs = Some(50);
    let junk = || Input::ConnBack {
        conn: ConnRef {
            idx: 99,
            generation: 1,
        },
    };
    for i in 1..=300 {
        let input = if i == 290 {
            Input::Move(deciding)
        } else {
            junk()
        };
        // try_send never yields, so the runner sees all 300 at once, with the clock already
        // past the flag timer.
        rig.tx.try_send(input).unwrap();
    }
    rig.clock.advance_to(1_065);
    settle().await;
    assert_eq!(
        rig.shared.metrics().flags,
        0,
        "the move at 290 was stepped before the timer"
    );
    assert_eq!(
        rig.sink.kinds_for(BC).last().map(String::as_str),
        Some("move")
    );
}

#[tokio::test(flavor = "current_thread")]
async fn a_snapshot_pass_is_confirmed_only_after_its_mark_is_committed() {
    let rig = rig();
    for id in 1..=3 {
        rig.tx.send(create(id, 18_000)).await.unwrap();
    }
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    assert_eq!(rig.shared.rotation(), None);

    rig.tx
        .send(Input::Snapshot {
            limit: 2,
            begin: true,
        })
        .await
        .unwrap();
    settle().await;
    let p = rig.shared.rotation().unwrap();
    assert_eq!((p.pass, p.wrapped, p.failed), (1, false, None));
    assert_eq!(rig.shared.rotation_confirmed(), None);

    rig.tx
        .send(Input::Snapshot {
            limit: 2,
            begin: false,
        })
        .await
        .unwrap();
    settle().await;
    let p = rig.shared.rotation().unwrap();
    assert!(p.wrapped);
    assert_eq!(p.seq_mark, 6, "three Create and three Snapshot records");
    let batch = rig.shared.journal.take();
    assert_eq!(batch.mark, 6);
    assert_eq!(
        batch
            .records
            .iter()
            .filter(|r| matches!(r, JournalRec::Snapshot(_)))
            .count(),
        3
    );
    assert_eq!(
        rig.shared.rotation_confirmed(),
        None,
        "taken is not committed"
    );
    rig.shared.journal.commit(5);
    assert_eq!(rig.shared.rotation_confirmed(), None);
    rig.shared.journal.commit(6);
    assert_eq!(rig.shared.rotation_confirmed(), Some(1));
    // The next pass starts unconfirmed.
    rig.tx
        .send(Input::Snapshot {
            limit: 1,
            begin: true,
        })
        .await
        .unwrap();
    settle().await;
    assert_eq!(rig.shared.rotation_confirmed(), None);
}

#[tokio::test(flavor = "current_thread")]
async fn announced_recoveries_hold_back_rotation_and_are_visible_to_the_driver() {
    let rig = rig();
    assert_eq!(rig.shared.recoveries_pending(), 0);
    rig.tx
        .send(Input::ExpectRecoveries { count: 1 })
        .await
        .unwrap();
    settle().await;
    assert_eq!(rig.shared.recoveries_pending(), 1);

    // A pass that starts now does nothing and is never confirmed.
    rig.tx
        .send(Input::Snapshot {
            limit: 10,
            begin: true,
        })
        .await
        .unwrap();
    settle().await;
    let p = rig.shared.rotation().unwrap();
    assert!(p.deferred && !p.wrapped);
    assert_eq!(rig.shared.rotation_confirmed(), None);
    assert!(rig.shared.journal.take().records.is_empty());

    // The recovery arrives: the count drops and the game is journaled again at once.
    let player = |name: &str| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: None,
    };
    rig.tx
        .send(Input::Recover(Box::new(RecoverIn {
            snapshot: SnapshotRec {
                header: CreateRec {
                    game_id: 1,
                    white: 1,
                    black: 2,
                    initial_cs: 18_000,
                    increment_cs: 0,
                    rated: true,
                    perf: 1,
                    start_ms: 0,
                    flags: 0,
                    source_id: 0,
                },
                moves: Vec::new(),
                clk_cs: Vec::new(),
                white_cs: 18_000,
                black_cs: 18_000,
                status: Status::Started,
            },
            tail: Vec::new(),
            white: player("alice"),
            black: player("bob"),
        })))
        .await
        .unwrap();
    settle().await;
    assert_eq!(rig.shared.recoveries_pending(), 0);
    let batch = rig.shared.journal.take();
    assert!(matches!(batch.records.as_slice(), [JournalRec::Snapshot(s)] if s.game_id() == 1));

    // Now the pass runs and can be confirmed.
    rig.tx
        .send(Input::Snapshot {
            limit: 10,
            begin: true,
        })
        .await
        .unwrap();
    settle().await;
    let p = rig.shared.rotation().unwrap();
    assert!(p.wrapped && !p.deferred);
    let batch = rig.shared.journal.take();
    rig.shared.journal.commit(batch.mark);
    assert_eq!(rig.shared.rotation_confirmed(), Some(p.pass));
}

#[tokio::test(flavor = "current_thread")]
async fn a_full_connection_is_closed_and_reported_once_per_iteration() {
    let rig = rig();
    rig.tx.send(create(1, 18_000)).await.unwrap();
    settle().await;
    rig.shared.journal.commit(rig.shared.journal.take().mark);
    let h = rig.sink.handle();
    rig.sink.full_for.lock().unwrap().insert(BC);
    // Three moves in one batch: black's queue is full for each of the three frames.
    rig.tx.send(mv(WC, h, "e2e4", 5)).await.unwrap();
    rig.tx.send(mv(BC, h, "e7e5", 6)).await.unwrap();
    rig.tx.send(mv(WC, h, "g1f3", 7)).await.unwrap();
    settle().await;
    assert_eq!(*rig.sink.overflowed.lock().unwrap(), [BC]);
    assert_eq!(
        rig.sink
            .kinds_for(WC)
            .iter()
            .filter(|k| *k == "presence")
            .count(),
        1
    );
}

#[test]
fn shard_time_and_socket_stamps_share_one_process_wide_clock() {
    use arena_server::shard::{MonoClock, TokioClock, mono_now_cs};
    let (a, b) = (TokioClock::new(), TokioClock::new());
    let first = mono_now_cs();
    std::thread::sleep(std::time::Duration::from_millis(30));
    let (x, y, last) = (a.now_cs(), b.now_cs(), mono_now_cs());
    assert!(first <= x && x <= last && first <= y && y <= last);
    assert!(last >= first + 2, "{first} {last}");
}
