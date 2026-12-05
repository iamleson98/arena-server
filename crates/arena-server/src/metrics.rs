//! Counters of the socket layer. Plain atomics, no registry, no allocation on the hot path. Label
//! sets are closed enums, so cardinality is fixed; no address, user or token is ever a label.
//!
//! Slice 7 exposes these (Prometheus text on the admin listener): [`Metrics::visit`] walks every
//! series as `(name, optional (label key, label value), value)`. Names ending in `_total` are
//! counters, the others gauges.

use std::sync::atomic::{AtomicU64, Ordering};

use crate::admission::Refusal;
use crate::auth::Reject;
use crate::close::CloseReason;

#[derive(Default)]
pub struct Metrics {
    /// TCP connections taken from the listener.
    pub accepted_total: AtomicU64,
    pub accept_errors_total: AtomicU64,
    /// Connections refused (before TLS, or after the upgrade for drain and shed), by reason.
    pub refused_total: [AtomicU64; Refusal::ALL.len()],
    pub tls_failed_total: AtomicU64,
    pub http_failed_total: AtomicU64,
    /// TLS handshakes plus HTTP upgrades in flight (gauge).
    pub handshaking: AtomicU64,
    /// WebSocket upgrades completed.
    pub upgrades_total: AtomicU64,
    /// Authenticated sockets (gauge).
    pub sockets: AtomicU64,
    /// Guest sockets on `/watch` (gauge).
    pub guest_sockets: AtomicU64,
    pub auth_ticket_total: AtomicU64,
    pub auth_resume_total: AtomicU64,
    /// Authentication failures by coarse reason (the client only sees 4401).
    pub auth_rejects_total: [AtomicU64; Reject::ALL.len()],
    /// Sockets closed, by reason.
    pub closed_total: [AtomicU64; CloseReason::ALL.len()],
    pub frames_in_total: AtomicU64,
    pub frames_out_total: AtomicU64,
    /// Handle-less game commands answered with `err gone`.
    pub gone_errs_total: AtomicU64,
    /// Heartbeats answered.
    pub pings_total: AtomicU64,
    /// Sockets admitted while the server shed load because their user holds a live game.
    pub shed_admitted_total: AtomicU64,
    /// `sub` frames refused because the socket held its 16 subscriptions already.
    pub subs_refused_total: AtomicU64,
    /// Socket tasks that ended in a panic (their registry entry was still removed).
    pub task_panics_total: AtomicU64,
}

pub fn inc(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

pub fn add(counter: &AtomicU64, n: u64) {
    counter.fetch_add(n, Ordering::Relaxed);
}

/// Decrements a gauge, never below zero.
pub fn dec(gauge: &AtomicU64) {
    let mut current = gauge.load(Ordering::Relaxed);
    while current > 0 {
        match gauge.compare_exchange_weak(
            current,
            current - 1,
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => return,
            Err(seen) => current = seen,
        }
    }
}

pub fn get(counter: &AtomicU64) -> u64 {
    counter.load(Ordering::Relaxed)
}

impl Metrics {
    pub fn refused(&self, why: Refusal) {
        inc(&self.refused_total[why.index()]);
    }

    pub fn rejected(&self, why: Reject) {
        inc(&self.auth_rejects_total[why.index()]);
    }

    pub fn closed(&self, why: CloseReason) {
        inc(&self.closed_total[why.index()]);
    }

    /// Every series with its current value.
    pub fn visit(
        &self,
        mut f: impl FnMut(&'static str, Option<(&'static str, &'static str)>, u64),
    ) {
        let plain: [(&'static str, &AtomicU64); 16] = [
            ("arena_conn_accepted_total", &self.accepted_total),
            ("arena_conn_accept_errors_total", &self.accept_errors_total),
            ("arena_conn_tls_failed_total", &self.tls_failed_total),
            ("arena_conn_http_failed_total", &self.http_failed_total),
            ("arena_conn_handshaking", &self.handshaking),
            ("arena_conn_upgrades_total", &self.upgrades_total),
            ("arena_conn_sockets", &self.sockets),
            ("arena_conn_guest_sockets", &self.guest_sockets),
            ("arena_conn_auth_ticket_total", &self.auth_ticket_total),
            ("arena_conn_auth_resume_total", &self.auth_resume_total),
            ("arena_conn_frames_in_total", &self.frames_in_total),
            ("arena_conn_frames_out_total", &self.frames_out_total),
            ("arena_conn_gone_errs_total", &self.gone_errs_total),
            ("arena_conn_shed_admitted_total", &self.shed_admitted_total),
            ("arena_conn_subs_refused_total", &self.subs_refused_total),
            ("arena_conn_task_panics_total", &self.task_panics_total),
        ];
        for (name, counter) in plain {
            f(name, None, get(counter));
        }
        f("arena_conn_pings_total", None, get(&self.pings_total));
        for why in Refusal::ALL {
            f(
                "arena_conn_refused_total",
                Some(("reason", why.label())),
                get(&self.refused_total[why.index()]),
            );
        }
        for why in Reject::ALL {
            f(
                "arena_conn_auth_rejects_total",
                Some(("reason", why.label())),
                get(&self.auth_rejects_total[why.index()]),
            );
        }
        for why in CloseReason::ALL {
            f(
                "arena_conn_closed_total",
                Some(("reason", why.label())),
                get(&self.closed_total[why.index()]),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visit_lists_every_series_once_with_bounded_labels() {
        let m = Metrics::default();
        m.refused(Refusal::PerIpCap);
        m.rejected(Reject::Replay);
        m.closed(CloseReason::SlowConsumer);
        inc(&m.sockets);
        dec(&m.sockets);
        dec(&m.sockets);
        let mut seen = Vec::new();
        m.visit(|name, label, value| seen.push((name, label, value)));
        assert_eq!(
            seen.len(),
            17 + Refusal::ALL.len() + Reject::ALL.len() + CloseReason::ALL.len()
        );
        let value = |name: &str, label: Option<(&str, &str)>| {
            seen.iter()
                .find(|(n, l, _)| *n == name && *l == label)
                .map(|(_, _, v)| *v)
        };
        assert_eq!(
            value("arena_conn_refused_total", Some(("reason", "per_ip_cap"))),
            Some(1)
        );
        assert_eq!(
            value("arena_conn_auth_rejects_total", Some(("reason", "replay"))),
            Some(1)
        );
        assert_eq!(
            value("arena_conn_closed_total", Some(("reason", "slow"))),
            Some(1)
        );
        assert_eq!(
            value("arena_conn_sockets", None),
            Some(0),
            "a gauge never underflows"
        );
        let labels: std::collections::HashSet<_> = seen.iter().map(|(n, l, _)| (*n, *l)).collect();
        assert_eq!(labels.len(), seen.len(), "no duplicate series");
    }
}
