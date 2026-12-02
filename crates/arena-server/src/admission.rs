//! Admission control before TLS: global socket cap, per-address concurrency, per-network
//! connection rate and handshake concurrency, global and per network (`docs/ARCHITECTURE.md` §8).
//!
//! Nothing here stores or exposes a raw address: addresses are hashed with a per-boot random
//! salt (`RandomState`) into 64-bit keys that live in memory only. A refused connection is
//! dropped at once, before any TLS work.
//!
//! Keys: IPv4 is limited per address and rate-limited per /24; IPv6 per /64 for both (a
//! subscriber owns at least a /64). IPv4-mapped IPv6 addresses count as IPv4.
//!
//! **Reconnect storm.** After a restart every client comes back at once, many of them from shared
//! (CGNAT) addresses. For `storm_window_ms` after boot the per-network rate and burst are
//! multiplied by `storm_multiplier`; everything else stays as it is, so the global socket cap,
//! the per-address cap and the handshake limits still bound the load.

use std::collections::HashMap;
use std::hash::BuildHasher;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::bucket::TokenBucket;
use crate::config::Limits;

const SHARDS: usize = 64;

/// Why a connection or socket was refused. Metrics label.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Refusal {
    /// The server is stopping.
    Draining = 0,
    /// Global socket cap reached.
    GlobalCap = 1,
    /// Too many concurrent connections from one address.
    PerIpCap = 2,
    /// Too many new connections per second from one network.
    NetRate = 3,
    /// Too many TLS handshakes in flight.
    HandshakeCap = 4,
    /// Writer lag: new sockets are shed (`journal_age`).
    Shed = 5,
    /// `Origin` header not in the allow list.
    Origin = 6,
}

impl Refusal {
    pub const ALL: [Refusal; 7] = [
        Refusal::Draining,
        Refusal::GlobalCap,
        Refusal::PerIpCap,
        Refusal::NetRate,
        Refusal::HandshakeCap,
        Refusal::Shed,
        Refusal::Origin,
    ];

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn label(self) -> &'static str {
        match self {
            Refusal::Draining => "draining",
            Refusal::GlobalCap => "global_cap",
            Refusal::PerIpCap => "per_ip_cap",
            Refusal::NetRate => "net_rate",
            Refusal::HandshakeCap => "handshake_cap",
            Refusal::Shed => "shed",
            Refusal::Origin => "origin",
        }
    }
}

type CountShard = Mutex<HashMap<u64, u32>>;
type BucketShard = Mutex<HashMap<u64, TokenBucket>>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The admission state of the listener.
pub struct Admission {
    max_sockets: usize,
    per_ip: u32,
    rate_per_s: u32,
    burst: u32,
    storm_until_ms: u64,
    storm_multiplier: u32,
    handshakes_per_net: u32,
    salt: std::hash::RandomState,
    epoch: Instant,
    open: AtomicUsize,
    ip_counts: Box<[CountShard]>,
    nets: Box<[BucketShard]>,
    /// Handshakes in flight per network.
    net_handshakes: Box<[CountShard]>,
    handshakes: Arc<Semaphore>,
    draining: AtomicBool,
    shedding: AtomicBool,
    shed_games: AtomicBool,
    unready: AtomicBool,
}

/// What a connection holds while it lives: its slot in the global and per-address counts, and
/// (until the WebSocket is up) a handshake permit.
pub struct Admitted {
    admission: Arc<Admission>,
    ip_key: u64,
    handshake: Option<OwnedSemaphorePermit>,
    /// The network whose in-flight handshake count this connection is part of.
    net_key: Option<u64>,
}

impl Admitted {
    /// The WebSocket is up: the handshake budget is free again. Returns whether a permit was
    /// held.
    pub fn finish_handshake(&mut self) -> bool {
        if let Some(net_key) = self.net_key.take() {
            self.admission.release_net_handshake(net_key);
        }
        self.handshake.take().is_some()
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        self.finish_handshake();
        self.admission.release(self.ip_key);
    }
}

impl Admission {
    pub fn new(limits: &Limits) -> Arc<Self> {
        Arc::new(Self {
            max_sockets: limits.max_sockets,
            per_ip: u32::try_from(limits.per_ip_sockets).unwrap_or(u32::MAX),
            rate_per_s: limits.new_conn_per_s,
            burst: limits.new_conn_burst,
            storm_until_ms: limits.storm_window_ms,
            storm_multiplier: limits.storm_multiplier.max(1),
            handshakes_per_net: u32::try_from(limits.handshakes_per_net).unwrap_or(u32::MAX),
            salt: std::hash::RandomState::new(),
            epoch: Instant::now(),
            open: AtomicUsize::new(0),
            ip_counts: (0..SHARDS).map(|_| Mutex::default()).collect(),
            nets: (0..SHARDS).map(|_| Mutex::default()).collect(),
            net_handshakes: (0..SHARDS).map(|_| Mutex::default()).collect(),
            handshakes: Arc::new(Semaphore::new(limits.handshake_concurrency)),
            draining: AtomicBool::new(false),
            shedding: AtomicBool::new(false),
            shed_games: AtomicBool::new(false),
            unready: AtomicBool::new(false),
        })
    }

    fn now_ms(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// `(per-address key, per-network key)`: salted 64-bit hashes, never the address itself.
    fn keys(&self, ip: IpAddr) -> (u64, u64) {
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
            v4 => v4,
        };
        match ip {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                (
                    self.salt.hash_one((4u8, o)),
                    self.salt.hash_one((24u8, [o[0], o[1], o[2]])),
                )
            }
            IpAddr::V6(v6) => {
                let net = self.salt.hash_one((64u8, prefix64(v6)));
                (net, net)
            }
        }
    }

    fn shard_of(key: u64) -> usize {
        (key as usize) % SHARDS
    }

    /// Rate and burst of a network's bucket at `now_ms`: multiplied during the boot-time storm
    /// window.
    fn net_limits(&self, now_ms: u64) -> (u32, u32) {
        if now_ms < self.storm_until_ms {
            (
                self.rate_per_s.saturating_mul(self.storm_multiplier),
                self.burst.saturating_mul(self.storm_multiplier),
            )
        } else {
            (self.rate_per_s, self.burst)
        }
    }

    /// Cheap checks before any TLS work. On success the connection holds an [`Admitted`].
    pub fn admit(self: &Arc<Self>, ip: IpAddr) -> Result<Admitted, Refusal> {
        self.admit_at(ip, self.now_ms())
    }

    /// [`Admission::admit`] at an explicit `now_ms` (milliseconds since boot).
    fn admit_at(self: &Arc<Self>, ip: IpAddr, now_ms: u64) -> Result<Admitted, Refusal> {
        if self.is_draining() {
            return Err(Refusal::Draining);
        }
        let (ip_key, net_key) = self.keys(ip);
        {
            let (rate, burst) = self.net_limits(now_ms);
            let mut nets = lock(&self.nets[Self::shard_of(net_key)]);
            let bucket = nets
                .entry(net_key)
                .or_insert_with(|| TokenBucket::new(rate, burst, now_ms));
            // A bucket made during the storm window falls back to the normal limits when it ends.
            bucket.retune(rate, burst);
            if !bucket.allow(now_ms) {
                return Err(Refusal::NetRate);
            }
        }
        if self.open.fetch_add(1, Ordering::Relaxed) >= self.max_sockets {
            self.open.fetch_sub(1, Ordering::Relaxed);
            return Err(Refusal::GlobalCap);
        }
        {
            let mut counts = lock(&self.ip_counts[Self::shard_of(ip_key)]);
            let n = counts.entry(ip_key).or_insert(0);
            if *n >= self.per_ip {
                drop(counts);
                self.open.fetch_sub(1, Ordering::Relaxed);
                return Err(Refusal::PerIpCap);
            }
            *n += 1;
        }
        // From here `Admitted::drop` undoes both counts.
        let mut admitted = Admitted {
            admission: Arc::clone(self),
            ip_key,
            handshake: None,
            net_key: None,
        };
        let permit = Arc::clone(&self.handshakes)
            .try_acquire_owned()
            .map_err(|_| Refusal::HandshakeCap)?;
        self.acquire_net_handshake(net_key)?;
        admitted.handshake = Some(permit);
        admitted.net_key = Some(net_key);
        Ok(admitted)
    }

    /// One more handshake in flight from `net_key`'s network, unless it holds its share.
    fn acquire_net_handshake(&self, net_key: u64) -> Result<(), Refusal> {
        let mut counts = lock(&self.net_handshakes[Self::shard_of(net_key)]);
        let n = counts.entry(net_key).or_insert(0);
        if *n >= self.handshakes_per_net {
            return Err(Refusal::HandshakeCap);
        }
        *n += 1;
        Ok(())
    }

    fn release_net_handshake(&self, net_key: u64) {
        let mut counts = lock(&self.net_handshakes[Self::shard_of(net_key)]);
        if let Some(n) = counts.get_mut(&net_key) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&net_key);
            }
        }
    }

    fn release(&self, ip_key: u64) {
        self.open.fetch_sub(1, Ordering::Relaxed);
        let mut counts = lock(&self.ip_counts[Self::shard_of(ip_key)]);
        if let Some(n) = counts.get_mut(&ip_key) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&ip_key);
            }
        }
    }

    /// Drops rate buckets that have refilled completely (housekeeping tick).
    pub fn prune(&self) {
        let now = self.now_ms();
        for shard in &self.nets {
            lock(shard).retain(|_, b| !b.is_idle(now));
        }
    }

    /// Connections currently counted (handshaking plus authenticated).
    pub fn open(&self) -> usize {
        self.open.load(Ordering::Relaxed)
    }

    pub fn set_draining(&self, on: bool) {
        self.draining.store(on, Ordering::Relaxed);
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Relaxed)
    }

    /// The writer is behind (`journal_age` over 2 s) or failing: new sockets of users without a
    /// live game get 4503.
    pub fn set_shedding(&self, on: bool) {
        self.shedding.store(on, Ordering::Relaxed);
    }

    pub fn is_shedding(&self) -> bool {
        self.shedding.load(Ordering::Relaxed)
    }

    /// The writer is behind (`journal_age` over 250 ms) or failing: the lobby answers new seeks
    /// and challenges with `err busy` (slice 7b reads [`Admission::is_shedding_games`]). Games
    /// in progress and their sockets are not affected.
    pub fn set_shed_games(&self, on: bool) {
        self.shed_games.store(on, Ordering::Relaxed);
    }

    pub fn is_shedding_games(&self) -> bool {
        self.shed_games.load(Ordering::Relaxed)
    }

    /// The process cannot serve as it should although it runs: still starting, or the store has
    /// been failing for longer than the grace (`journal.not_ready_after_ms`), or a core task
    /// died. `/readyz` is 503 meanwhile; running games continue.
    pub fn set_unready(&self, on: bool) {
        self.unready.store(on, Ordering::Relaxed);
    }

    pub fn is_unready(&self) -> bool {
        self.unready.load(Ordering::Relaxed)
    }

    /// `/readyz`: not draining and not [`unready`](Admission::set_unready). Shedding alone does
    /// not make the server unready: a probe-driven restart would only hurt the games in
    /// progress (D-32).
    pub fn is_ready(&self) -> bool {
        !self.is_draining() && !self.is_unready()
    }

    /// Tracked per-network buckets.
    #[cfg(test)]
    fn tracked_networks(&self) -> usize {
        self.nets.iter().map(|s| lock(s).len()).sum()
    }

    /// Networks with a handshake in flight.
    #[cfg(test)]
    fn networks_handshaking(&self) -> usize {
        self.net_handshakes.iter().map(|s| lock(s).len()).sum()
    }
}

fn prefix64(ip: Ipv6Addr) -> [u8; 8] {
    let o = ip.octets();
    [o[0], o[1], o[2], o[3], o[4], o[5], o[6], o[7]]
}

#[cfg(test)]
mod tests {
    use std::net::Ipv4Addr;

    use super::*;

    fn limits() -> Limits {
        Limits {
            max_sockets: 1000,
            per_ip_sockets: 3,
            new_conn_per_s: 1000,
            new_conn_burst: 1000,
            handshake_concurrency: 100,
            // Off: the tests below drive the rates themselves.
            storm_window_ms: 0,
            ..Limits::default()
        }
    }

    fn v4(a: u8, b: u8, c: u8, d: u8) -> IpAddr {
        IpAddr::V4(Ipv4Addr::new(a, b, c, d))
    }

    #[test]
    fn per_ip_cap_counts_concurrent_connections_and_releases_on_drop() {
        let a = Admission::new(&limits());
        let ip = v4(10, 0, 0, 1);
        let held: Vec<_> = (0..3).map(|_| a.admit(ip).unwrap()).collect();
        assert_eq!(a.open(), 3);
        assert_eq!(a.admit(ip).err(), Some(Refusal::PerIpCap));
        assert_eq!(a.open(), 3, "a refusal rolls its count back");
        assert!(
            a.admit(v4(10, 0, 0, 2)).is_ok(),
            "another address is unaffected"
        );
        drop(held);
        assert_eq!(a.open(), 0);
        assert!(a.admit(ip).is_ok());
    }

    #[test]
    fn global_cap() {
        let a = Admission::new(&Limits {
            max_sockets: 2,
            per_ip_sockets: 10,
            ..limits()
        });
        let _x = a.admit(v4(1, 1, 1, 1)).unwrap();
        let _y = a.admit(v4(1, 1, 1, 2)).unwrap();
        assert_eq!(a.admit(v4(1, 1, 1, 3)).err(), Some(Refusal::GlobalCap));
        assert_eq!(a.open(), 2);
    }

    #[test]
    fn new_connection_rate_is_per_slash_24_and_per_slash_64() {
        let a = Admission::new(&Limits {
            new_conn_per_s: 1,
            new_conn_burst: 3,
            per_ip_sockets: 100,
            ..limits()
        });
        // Four hosts of one /24 share three tokens.
        let mut kept = Vec::new();
        for host in 1..=3 {
            kept.push(a.admit(v4(192, 0, 2, host)).unwrap());
        }
        assert_eq!(a.admit(v4(192, 0, 2, 200)).err(), Some(Refusal::NetRate));
        assert!(
            a.admit(v4(192, 0, 3, 1)).is_ok(),
            "the next /24 has its own bucket"
        );
        // IPv6: one /64.
        let v6 =
            |tail: u16, net: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, net, 0, 0, 0, tail));
        for tail in 1..=3 {
            kept.push(a.admit(v6(tail, 1)).unwrap());
        }
        assert_eq!(a.admit(v6(9, 1)).err(), Some(Refusal::NetRate));
        assert!(a.admit(v6(1, 2)).is_ok());
        // An IPv4-mapped address is the IPv4 address.
        let mapped = IpAddr::V6(Ipv4Addr::new(192, 0, 2, 7).to_ipv6_mapped());
        assert_eq!(a.admit(mapped).err(), Some(Refusal::NetRate));
    }

    #[test]
    fn ipv6_concurrency_is_per_slash_64() {
        let a = Admission::new(&limits());
        let v6 = |tail: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 1, 0, 0, 0, tail));
        let _held: Vec<_> = (1..=3).map(|t| a.admit(v6(t)).unwrap()).collect();
        assert_eq!(a.admit(v6(4)).err(), Some(Refusal::PerIpCap));
    }

    #[test]
    fn handshake_limit_and_release() {
        let a = Admission::new(&Limits {
            handshake_concurrency: 2,
            per_ip_sockets: 10,
            ..limits()
        });
        let mut one = a.admit(v4(1, 0, 0, 1)).unwrap();
        let _two = a.admit(v4(1, 0, 1, 1)).unwrap();
        assert_eq!(a.admit(v4(1, 0, 2, 1)).err(), Some(Refusal::HandshakeCap));
        assert_eq!(a.open(), 2, "the refused one released its counts");
        assert!(one.finish_handshake());
        assert!(!one.finish_handshake());
        assert!(a.admit(v4(1, 0, 3, 1)).is_ok());
    }

    #[test]
    fn a_boot_time_storm_window_multiplies_the_network_rate_then_ends() {
        let a = Admission::new(&Limits {
            new_conn_per_s: 1,
            new_conn_burst: 3,
            per_ip_sockets: 100,
            storm_window_ms: 60_000,
            storm_multiplier: 5,
            ..limits()
        });
        let host = |n: u8| v4(198, 51, 100, n);
        // Inside the window one /24 gets 5 x 3 tokens.
        let mut kept = Vec::new();
        for n in 1..=15 {
            kept.push(a.admit_at(host(n), 0).unwrap());
        }
        assert_eq!(a.admit_at(host(16), 0).err(), Some(Refusal::NetRate));
        // Five times the refill as well: 5 tokens a second.
        assert!(a.admit_at(host(17), 200).is_ok());
        assert_eq!(a.admit_at(host(18), 200).err(), Some(Refusal::NetRate));
        // After the window the same bucket is back to 1 a second, burst 3: it was full, so it
        // holds 3 tokens, not 15.
        for n in 20..23 {
            assert!(a.admit_at(host(n), 61_000).is_ok());
        }
        assert_eq!(a.admit_at(host(23), 61_000).err(), Some(Refusal::NetRate));
        assert!(a.admit_at(host(24), 62_000).is_ok());
        // A network first seen after the window never had the multiplier.
        let late = |n: u8| v4(203, 0, 113, n);
        for n in 1..=3 {
            assert!(a.admit_at(late(n), 70_000).is_ok());
        }
        assert_eq!(a.admit_at(late(4), 70_000).err(), Some(Refusal::NetRate));
        // The window can be switched off.
        let off = Admission::new(&Limits {
            new_conn_per_s: 1,
            new_conn_burst: 3,
            storm_window_ms: 0,
            ..limits()
        });
        for n in 1..=3 {
            assert!(off.admit_at(host(n), 0).is_ok());
        }
        assert_eq!(off.admit_at(host(4), 0).err(), Some(Refusal::NetRate));
    }

    #[test]
    fn one_network_cannot_hold_every_handshake() {
        let a = Admission::new(&Limits {
            handshakes_per_net: 2,
            handshake_concurrency: 10,
            per_ip_sockets: 10,
            ..limits()
        });
        let host = |n: u8| v4(198, 51, 100, n);
        let mut first = a.admit(host(1)).unwrap();
        let _second = a.admit(host(2)).unwrap();
        // The /24 holds its two; the global budget is far from used.
        assert_eq!(a.admit(host(3)).err(), Some(Refusal::HandshakeCap));
        assert_eq!(a.open(), 2, "the refused one rolled its counts back");
        assert!(
            a.admit(v4(203, 0, 113, 1)).is_ok(),
            "another network is fine"
        );
        // A finished handshake gives its share back at once.
        assert!(first.finish_handshake());
        let third = a.admit(host(3)).unwrap();
        assert_eq!(a.admit(host(4)).err(), Some(Refusal::HandshakeCap));
        // So does a connection that dies during its handshake.
        drop(third);
        assert!(a.admit(host(4)).is_ok());
        // IPv6: one /64 is one network.
        let v6 = |tail: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 7, 7, 0, 0, 0, tail));
        let _x = a.admit(v6(1)).unwrap();
        let _y = a.admit(v6(2)).unwrap();
        assert_eq!(a.admit(v6(3)).err(), Some(Refusal::HandshakeCap));
    }

    #[test]
    fn handshake_counts_do_not_leak() {
        let a = Admission::new(&Limits {
            handshakes_per_net: 3,
            handshake_concurrency: 2,
            ..limits()
        });
        let host = |n: u8| v4(198, 51, 100, n);
        let x = a.admit(host(1)).unwrap();
        let y = a.admit(host(2)).unwrap();
        // The global semaphore refuses; the per-network count is not charged.
        assert_eq!(a.admit(host(3)).err(), Some(Refusal::HandshakeCap));
        drop((x, y));
        assert_eq!(a.networks_handshaking(), 0);
        assert_eq!(a.open(), 0);
    }

    #[test]
    fn draining_refuses_everything_and_readiness_follows() {
        let a = Admission::new(&limits());
        assert!(a.is_ready());
        a.set_shedding(true);
        a.set_shed_games(true);
        assert!(a.is_ready(), "shedding alone is not unreadiness (D-32)");
        assert!(a.is_shedding() && a.is_shedding_games());
        a.set_unready(true);
        assert!(!a.is_ready());
        a.set_unready(false);
        a.set_draining(true);
        assert!(!a.is_ready());
        assert_eq!(a.admit(v4(1, 1, 1, 1)).err(), Some(Refusal::Draining));
    }

    #[test]
    fn idle_buckets_are_pruned() {
        let a = Admission::new(&Limits {
            new_conn_per_s: 1000,
            new_conn_burst: 2,
            ..limits()
        });
        let _c = a.admit(v4(9, 9, 9, 9)).unwrap();
        assert_eq!(a.tracked_networks(), 1);
        std::thread::sleep(std::time::Duration::from_millis(10));
        a.prune();
        assert_eq!(a.tracked_networks(), 0);
    }

    #[test]
    fn keys_depend_on_the_boot_salt_and_hide_the_address() {
        let a = Admission::new(&limits());
        let b = Admission::new(&limits());
        let ip = v4(10, 1, 2, 3);
        assert_eq!(a.keys(ip), a.keys(ip));
        assert_ne!(a.keys(ip), b.keys(ip), "a fresh salt per boot");
        let (ip_key, net_key) = a.keys(ip);
        assert_ne!(ip_key, net_key);
        assert_eq!(a.keys(v4(10, 1, 2, 4)).1, net_key, "same /24");
    }
}
