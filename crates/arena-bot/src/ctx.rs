//! State shared by every bot task of one run: the target, the knobs, the ledger, the counters.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use tokio::sync::watch;

use crate::hist::Hist;
use crate::ledger::Ledger;
use crate::net::Target;

/// A time control: initial seconds and increment seconds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tc {
    pub init_s: u32,
    pub inc_s: u32,
}

/// The knobs of the bot players.
#[derive(Clone, Debug)]
pub struct PlayCfg {
    pub seed: u64,
    /// Time controls and their weights; users are spread over them in pairs.
    pub tcs: Vec<(Tc, f64)>,
    pub rated_fraction: f64,
    pub think_median_ms: f64,
    pub think_sigma: f64,
    /// Weights of how a game is planned to end: resign, draw agreed, abort, fool's mate, play on.
    pub plan_weights: [f64; 5],
    /// A resign or a draw offer comes at a ply in this range.
    pub plies: (u32, u32),
    /// A game that is still going at this ply is resigned by the side to move.
    pub max_plies: u32,
    /// Per move sent, the chance that the socket is dropped and reopened.
    pub reconnect_prob: f64,
    /// The share of players that stop reading for `stall_ms` once a game is under way.
    pub slow_fraction: f64,
    pub stall_ms: u64,
    pub seek_gap_ms: (u64, u64),
    pub backoff_base_ms: u64,
    pub backoff_cap_ms: u64,
    pub use_resume: bool,
}

impl Default for PlayCfg {
    fn default() -> Self {
        Self {
            seed: 1,
            tcs: vec![
                (
                    Tc {
                        init_s: 60,
                        inc_s: 0,
                    },
                    3.0,
                ),
                (
                    Tc {
                        init_s: 180,
                        inc_s: 2,
                    },
                    5.0,
                ),
                (
                    Tc {
                        init_s: 600,
                        inc_s: 5,
                    },
                    2.0,
                ),
            ],
            rated_fraction: 0.7,
            think_median_ms: 1_500.0,
            think_sigma: 0.7,
            plan_weights: [0.35, 0.10, 0.05, 0.05, 0.45],
            plies: (6, 70),
            max_plies: 120,
            reconnect_prob: 0.0,
            slow_fraction: 0.0,
            stall_ms: 50_000,
            seek_gap_ms: (200, 2_000),
            backoff_base_ms: 200,
            backoff_cap_ms: 3_000,
            use_resume: true,
        }
    }
}

#[derive(Default)]
pub struct Stats {
    pub open: AtomicI64,
    pub open_peak: AtomicI64,
    pub connects: AtomicU64,
    pub connect_failures: AtomicU64,
    pub login_rejects: AtomicU64,
    pub reconnects: AtomicU64,
    pub moves_sent: AtomicU64,
    pub moves_acked: AtomicU64,
    pub games_started: AtomicU64,
    pub games_ended: AtomicU64,
    pub games_gone: AtomicU64,
    pub frames_in: AtomicU64,
    pub parse_errors: AtomicU64,
    pub rating_frames: AtomicU64,
    pub mirror_errors: AtomicU64,
    pub storm_reconnected: AtomicU64,
    pub kill_reconnected: AtomicU64,
    pub slow_stalled: AtomicU64,
    pub slow_closed_4408: AtomicU64,
    pub slow_closed_other: AtomicU64,
    pub slow_not_closed: AtomicU64,
    pub silent_stalled: AtomicU64,
    pub silent_closed_4408: AtomicU64,
    pub silent_closed_other: AtomicU64,
    pub silent_not_closed: AtomicU64,
    pub unexpected_4408: AtomicU64,
    pub idle_unexpected_closes: AtomicU64,
    pub closes: Mutex<BTreeMap<String, u64>>,
    pub errs: Mutex<BTreeMap<String, u64>>,
    pub rtt: Hist,
    pub connect_ms: Hist,
    pub storm_ms: Hist,
    pub kill_ms: Hist,
}

pub(crate) fn bump(map: &Mutex<BTreeMap<String, u64>>, key: &str) {
    *map.lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(key.to_owned())
        .or_insert(0) += 1;
}

impl Stats {
    pub fn close(&self, key: &str) {
        bump(&self.closes, key);
    }

    pub fn server_err(&self, code: &str) {
        bump(&self.errs, code);
    }

    pub fn opened(&self) {
        let now = self.open.fetch_add(1, Relaxed) + 1;
        self.open_peak.fetch_max(now, Relaxed);
    }

    pub fn closed(&self) {
        self.open.fetch_sub(1, Relaxed);
    }
}

pub struct Ctx {
    pub target: Target,
    pub cfg: PlayCfg,
    pub ledger: Mutex<Ledger>,
    pub stats: Stats,
    /// Server incarnation: bumped by the crash scenario right after a kill.
    pub epoch: AtomicU32,
    /// No new seeks; a player leaves when its game ends.
    pub stop_seeking: AtomicBool,
    /// Finish now: players resign their games, idle sockets leave.
    pub hard_stop: AtomicBool,
    /// Storm generation: every change makes all sockets drop and reconnect.
    pub storm: watch::Sender<u64>,
    pub storm_window_ms: AtomicU64,
    pub storm_at: Mutex<Option<Instant>>,
    pub kill_at: Mutex<Option<Instant>>,
}

impl Ctx {
    pub fn new(target: Target, cfg: PlayCfg) -> Self {
        Self {
            target,
            cfg,
            ledger: Mutex::new(Ledger::new()),
            stats: Stats::default(),
            epoch: AtomicU32::new(0),
            stop_seeking: AtomicBool::new(false),
            hard_stop: AtomicBool::new(false),
            storm: watch::channel(0).0,
            storm_window_ms: AtomicU64::new(10_000),
            storm_at: Mutex::new(None),
            kill_at: Mutex::new(None),
        }
    }

    pub fn ledger(&self) -> MutexGuard<'_, Ledger> {
        self.ledger.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn epoch(&self) -> u32 {
        self.epoch.load(Relaxed)
    }

    pub fn stopping(&self) -> bool {
        self.stop_seeking.load(Relaxed)
    }

    pub fn hard_stopping(&self) -> bool {
        self.hard_stop.load(Relaxed)
    }
}

/// Time controls of the form `60+0:3,180+2:5` (weights after the colon, default 1).
pub fn parse_tcs(text: &str) -> Result<Vec<(Tc, f64)>, String> {
    let mut out = Vec::new();
    for item in text.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (tc, weight) = item.split_once(':').unwrap_or((item, "1"));
        let (init, inc) = tc
            .split_once('+')
            .ok_or_else(|| format!("time control {tc:?} is not INIT+INC"))?;
        out.push((
            Tc {
                init_s: init
                    .parse()
                    .map_err(|_| format!("bad initial time in {tc:?}"))?,
                inc_s: inc
                    .parse()
                    .map_err(|_| format!("bad increment in {tc:?}"))?,
            },
            weight
                .parse()
                .map_err(|_| format!("bad weight in {item:?}"))?,
        ));
    }
    if out.is_empty() {
        return Err("no time control given".to_owned());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn time_controls_parse() {
        let tcs = parse_tcs("60+0:3, 180+2").unwrap();
        assert_eq!(
            tcs[0],
            (
                Tc {
                    init_s: 60,
                    inc_s: 0
                },
                3.0
            )
        );
        assert_eq!(tcs[1].1, 1.0);
        assert!(parse_tcs("60").is_err() && parse_tcs("").is_err());
    }
}
