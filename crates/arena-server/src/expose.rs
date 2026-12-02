//! Prometheus text exposition of every counter the server keeps. Pure string building; the
//! admin listener serves it on `/metrics` (loopback only, `docs/RUNBOOK.md`). No address, user,
//! ticket or game id is ever a label.

use std::fmt::Write as _;
use std::sync::Arc;

use crate::conn::ConnCtx;
use crate::lobby::LobbyStats;
use crate::shard::{Metrics as ShardMetrics, Shared};
use crate::store_metrics::StoreMetrics;

type Label = Option<(&'static str, &'static str)>;

/// Appends series; a `# TYPE` line precedes the first series of every name that is a plain
/// counter (`_total`) or gauge (histogram parts get none).
struct Out {
    text: String,
    last: &'static str,
}

impl Out {
    fn series(&mut self, name: &'static str, label: Label, value: u64) {
        if name != self.last {
            self.last = name;
            let histogram_part = ["_bucket", "_count"].iter().any(|s| name.ends_with(s));
            if !histogram_part {
                let kind = if name.ends_with("_total") {
                    "counter"
                } else {
                    "gauge"
                };
                let _ = writeln!(self.text, "# TYPE {name} {kind}");
            }
        }
        let _ = match label {
            Some((key, val)) => writeln!(self.text, "{name}{{{key}=\"{val}\"}} {value}"),
            None => writeln!(self.text, "{name} {value}"),
        };
    }
}

/// The whole exposition: socket layer, game shards (summed), admission state, the lobby and,
/// when there is a store, the driver and checkpoint series.
pub fn render(
    ctx: &ConnCtx,
    shards: &[Arc<Shared>],
    store: Option<&StoreMetrics>,
    lobby: Option<&LobbyStats>,
) -> String {
    let mut out = Out {
        text: String::with_capacity(8 * 1024),
        last: "",
    };
    ctx.metrics.visit(|n, l, v| out.series(n, l, v));
    let mut sum = ShardMetrics::default();
    for shard in shards {
        sum.add(&shard.metrics());
    }
    let games: [(&'static str, u64); 14] = [
        ("arena_game_moves_total", sum.moves),
        ("arena_game_created_total", sum.games_created),
        ("arena_game_recovered_total", sum.games_recovered),
        ("arena_game_ended_total", sum.games_ended),
        ("arena_game_flags_total", sum.flags),
        ("arena_game_resyncs_total", sum.resyncs),
        ("arena_game_err_frames_total", sum.err_frames),
        ("arena_game_stale_handles_total", sum.stale_handles),
        ("arena_game_frames_total", sum.frames),
        ("arena_game_timers_fired_total", sum.timers_fired),
        ("arena_game_panics_total", sum.panics),
        ("arena_game_spectator_refused_total", sum.spectator_refused),
        (
            "arena_game_recover_aborted_total",
            sum.games_recover_aborted,
        ),
        (
            "arena_games_live",
            (sum.games_created + sum.games_recovered).saturating_sub(sum.games_ended),
        ),
    ];
    for (name, value) in games {
        out.series(name, None, value);
    }
    let a = &ctx.admission;
    out.series("arena_ready", None, u64::from(a.is_ready()));
    out.series("arena_draining", None, u64::from(a.is_draining()));
    out.series("arena_open_connections", None, a.open() as u64);
    if let Some(lobby) = lobby {
        lobby.visit(|n, l, v| out.series(n, l, v));
    }
    if let Some(store) = store {
        store.visit(|n, l, v| out.series(n, l, v));
    }
    out.text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_and_gauges_are_typed_once_and_labels_are_quoted() {
        let mut out = Out {
            text: String::new(),
            last: "",
        };
        out.series("arena_x_total", Some(("reason", "a")), 1);
        out.series("arena_x_total", Some(("reason", "b")), 2);
        out.series("arena_y", None, 3);
        out.series("arena_h_bucket", Some(("le", "+Inf")), 4);
        assert_eq!(
            out.text,
            "# TYPE arena_x_total counter\narena_x_total{reason=\"a\"} 1\n\
             arena_x_total{reason=\"b\"} 2\n# TYPE arena_y gauge\narena_y 3\n\
             arena_h_bucket{le=\"+Inf\"} 4\n"
        );
    }
}
