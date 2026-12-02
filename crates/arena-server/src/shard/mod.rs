//! Game shards: the pure core ([`ShardCore`]) and its async runner ([`run`]).

mod engine;
mod run;
mod types;

pub use engine::{GameView, ShardCore};
pub use run::{
    ConnSink, Delivery, JournalBatch, JournalBuf, MOVE_BOUNDS_US, ManualClock, MonoClock,
    MoveLatency, MoveLatencyTotals, Shared, TokioClock, mono_now_cs, run,
};
pub use types::*;
