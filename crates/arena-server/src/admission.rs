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
//! **Guests** (`GET /watch`, D-52) are admitted like every connection, then counted once more
//! when they ask to upgrade: at most `spectate.max_guest_sockets` in all and
//! `spectate.guest_per_ip` per address. `validate` keeps the guest total plus the handshake budget
//! inside `limits.max_sockets`, so guests can never fill the socket cap the players need.
//!
//! **Plain HTTP connections** (the viewer and `/pub/v1`, D-54, D-55) are counted the same way
//! from their first request until they close or upgrade: at most `pub.max_http_conns`, also
//! inside `limits.max_sockets` in `validate`, so a crowd of browsers polling the public API
//! cannot hold the sockets the players need either.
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
use crate::config::{Limits, PubSection, SpectateSection};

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
    /// `spectate.max_guest_sockets` reached.
    GuestCap = 7,
    /// Too many guest sockets from one address.
    GuestPerIp = 8,
    /// `pub.max_http_conns` reached.
    HttpCap = 9,
}

impl Refusal {
    pub const ALL: [Refusal; 10] = [
        Refusal::Draining,
        Refusal::GlobalCap,
        Refusal::PerIpCap,
        Refusal::NetRate,
        Refusal::HandshakeCap,
        Refusal::Shed,
        Refusal::Origin,
        Refusal::GuestCap,
        Refusal::GuestPerIp,
        Refusal::HttpCap,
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
            Refusal::GuestCap => "guest_cap",
            Refusal::GuestPerIp => "guest_per_ip",
            Refusal::HttpCap => "http_cap",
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
    max_guests: usize,
    guest_per_ip: u32,
    /// Guest sockets (upgraded or upgrading on `/watch`).
    guests: AtomicUsize,
    guest_counts: Box<[CountShard]>,
    max_http: usize,
    /// Connections serving plain HTTP requests (not upgraded).
    http: AtomicUsize,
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
    /// The salted key of the connection's network for the public API's rate limits (IPv4 /24,
    /// IPv6 /48: one site behind one prefix).
    net: u64,
    /// The salted key of the connection's address for the same-network rule of rated pools
    /// (D-60): the exact IPv4 address, the IPv6 /64; never 0.
    pairing_key: u64,
    handshake: Option<OwnedSemaphorePermit>,
    /// The network whose in-flight handshake count this connection is part of.
    net_key: Option<u64>,
    /// Counted as a guest socket ([`Admission::admit_guest`]).
    guest: bool,
    /// Counted as a plain HTTP connection ([`Admission::admit_http`]).
    http: bool,
}

impl Admitted {
    /// The salted per-network key (never the address): the public API's rate limits use it.
    pub fn net(&self) -> u64 {
        self.net
    }

    /// The salted key of the connection's address for the same-network rule of rated pools: the
    /// exact IPv4 address (an IPv4-mapped IPv6 address counts as IPv4) and the IPv6 /64, as the
    /// per-address admission cap counts them. Not the IPv4 /24: carrier NAT puts thousands of
    /// strangers on one /24, while players at one home share the exact address. Never 0, which
    /// the pairing reads as unknown.
    pub fn pairing_key(&self) -> u64 {
        self.pairing_key
    }

    /// The WebSocket is up: the handshake budget is free again. Returns whether a permit was
    /// held.
    pub fn finish_handshake(&mut self) -> bool {
        if let Some(net_key) = self.net_key.take() {
            self.admission.release_net_handshake(net_key);
        }
        self.handshake.take().is_some()
    }

    /// The connection upgrades or ends: it no longer counts as a plain HTTP connection.
    pub fn end_http(&mut self) {
        if std::mem::take(&mut self.http) {
            self.admission.http.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        self.finish_handshake();
        self.end_http();
        if self.guest {
            self.admission.release_guest(self.ip_key);
        }
        self.admission.release(self.ip_key);
    }
}

impl Admission {
    /// Admission with the default guest and HTTP caps (`SpectateSection::default`,
    /// `PubSection::default`).
    pub fn new(limits: &Limits) -> Arc<Self> {
        Self::with_guests(
            limits,
            &SpectateSection::default(),
            PubSection::default().max_http_conns,
        )
    }

    pub fn with_guests(
        limits: &Limits,
        spectate: &SpectateSection,
        max_http_conns: usize,
    ) -> Arc<Self> {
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
            max_guests: spectate.max_guest_sockets,
            guest_per_ip: u32::try_from(spectate.guest_per_ip).unwrap_or(u32::MAX),
            guests: AtomicUsize::new(0),
            guest_counts: (0..SHARDS).map(|_| Mutex::default()).collect(),
            max_http: max_http_conns,
            http: AtomicUsize::new(0),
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

    /// The salted key of a ticket's device id (`dh`) for the same-network rule of rated pools
    /// (D-60): the same per-boot salt as the network keys, in its own domain; never 0. The id
    /// itself is never kept or logged.
    pub fn device_key(&self, device: &str) -> u64 {
        self.salt.hash_one((0xD1u8, device)).max(1)
    }

    /// The public API's network key: the admission network for IPv4 (`net_key`), the /48 for
    /// IPv6.
    fn public_net(&self, ip: IpAddr, net_key: u64) -> u64 {
        match ip {
            IpAddr::V6(v6) if v6.to_ipv4_mapped().is_none() => {
                let o = v6.octets();
                self.salt
                    .hash_one((48u8, [o[0], o[1], o[2], o[3], o[4], o[5]]))
            }
            _ => net_key,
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
            net: self.public_net(ip, net_key),
            pairing_key: ip_key.max(1),
            handshake: None,
            net_key: None,
            guest: false,
            http: false,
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

    /// Counts an admitted connection as a guest socket (`GET /watch`), unless the server is
    /// draining or shedding, or the guest total or the address's guest share is reached. The
    /// count is undone when `admitted` drops. Asking twice is a no-op.
    pub fn admit_guest(&self, admitted: &mut Admitted) -> Result<(), Refusal> {
        if admitted.guest {
            return Ok(());
        }
        if self.is_draining() {
            return Err(Refusal::Draining);
        }
        if self.is_shedding() {
            return Err(Refusal::Shed);
        }
        if self.guests.fetch_add(1, Ordering::Relaxed) >= self.max_guests {
            self.guests.fetch_sub(1, Ordering::Relaxed);
            return Err(Refusal::GuestCap);
        }
        let mut counts = lock(&self.guest_counts[Self::shard_of(admitted.ip_key)]);
        let n = counts.entry(admitted.ip_key).or_insert(0);
        if *n >= self.guest_per_ip {
            if *n == 0 {
                counts.remove(&admitted.ip_key);
            }
            drop(counts);
            self.guests.fetch_sub(1, Ordering::Relaxed);
            return Err(Refusal::GuestPerIp);
        }
        *n += 1;
        admitted.guest = true;
        Ok(())
    }

    fn release_guest(&self, ip_key: u64) {
        self.guests.fetch_sub(1, Ordering::Relaxed);
        let mut counts = lock(&self.guest_counts[Self::shard_of(ip_key)]);
        if let Some(n) = counts.get_mut(&ip_key) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&ip_key);
            }
        }
    }

    /// Counts an admitted connection as a plain HTTP connection (its first request on a path
    /// that is not an upgrade), unless `pub.max_http_conns` is reached. The count is undone by
    /// [`Admitted::end_http`] or when `admitted` drops. Asking twice is a no-op.
    pub fn admit_http(&self, admitted: &mut Admitted) -> Result<(), Refusal> {
        if admitted.http {
            return Ok(());
        }
        if self.http.fetch_add(1, Ordering::Relaxed) >= self.max_http {
            self.http.fetch_sub(1, Ordering::Relaxed);
            return Err(Refusal::HttpCap);
        }
        admitted.http = true;
        Ok(())
    }

    /// Plain HTTP connections counted right now.
    pub fn http_conns(&self) -> usize {
        self.http.load(Ordering::Relaxed)
    }

    /// Guest sockets counted right now.
    pub fn guests(&self) -> usize {
        self.guests.load(Ordering::Relaxed)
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
        assert_eq!(a.admit(ip).unwrap().net(), net_key);
        let v6 = |s: &str| IpAddr::V6(s.parse().unwrap());
        let site = a.admit(v6("2001:db8:1:2::1")).unwrap().net();
        assert_eq!(
            a.admit(v6("2001:db8:1:ffff::9")).unwrap().net(),
            site,
            "the public API groups IPv6 by /48"
        );
        assert_ne!(a.admit(v6("2001:db8:2:2::1")).unwrap().net(), site);
        assert_ne!(
            a.keys(v6("2001:db8:1:2::1")).1,
            a.keys(v6("2001:db8:1:3::1")).1,
            "admission keeps the /64"
        );
        assert_eq!(
            a.admit(v6("::ffff:10.1.2.9")).unwrap().net(),
            net_key,
            "IPv4-mapped counts as IPv4"
        );
    }

    const HTTP: usize = 2_000;

    fn guests(max: usize, per_ip: usize) -> SpectateSection {
        SpectateSection {
            max_guest_sockets: max,
            guest_per_ip: per_ip,
            ..SpectateSection::default()
        }
    }

    /// Admits a connection and counts it as a guest whose upgrade is done.
    fn guest(a: &Arc<Admission>, ip: IpAddr) -> Result<Admitted, Refusal> {
        let mut admitted = a.admit(ip)?;
        a.admit_guest(&mut admitted)?;
        admitted.finish_handshake();
        Ok(admitted)
    }

    #[test]
    fn guests_have_a_total_and_a_per_address_cap_and_release_on_drop() {
        let lim = Limits {
            per_ip_sockets: 100,
            ..limits()
        };
        let a = Admission::with_guests(&lim, &guests(40, 32), HTTP);
        let ip = v4(10, 0, 0, 1);
        let mut held: Vec<_> = (0..32).map(|_| guest(&a, ip).unwrap()).collect();
        let mut third = a.admit(ip).unwrap();
        assert_eq!(
            a.admit_guest(&mut third),
            Err(Refusal::GuestPerIp),
            "the 33rd"
        );
        assert_eq!(a.guests(), 32, "a refusal rolls its count back");
        assert_eq!(
            a.open(),
            33,
            "the connection itself stays admitted until dropped"
        );
        drop(third);
        for n in 0..8 {
            held.push(guest(&a, v4(10, 0, 1, n)).unwrap());
        }
        assert_eq!(
            guest(&a, v4(10, 0, 2, 1)).err(),
            Some(Refusal::GuestCap),
            "the total cap"
        );
        assert_eq!(a.guests(), 40);
        held.truncate(31);
        assert!(guest(&a, ip).is_ok(), "a slot of the address came free");
        drop(held);
        assert_eq!(a.guests(), 0);
        assert_eq!(a.open(), 0);
        assert!(a.guest_counts.iter().all(|s| lock(s).is_empty()));
    }

    #[test]
    fn guests_are_refused_while_draining_or_shedding_and_asking_twice_is_free() {
        let a = Admission::with_guests(&limits(), &guests(10, 2), HTTP);
        let mut once = a.admit(v4(10, 0, 0, 1)).unwrap();
        a.admit_guest(&mut once).unwrap();
        a.admit_guest(&mut once).unwrap();
        assert_eq!(a.guests(), 1);
        a.set_shedding(true);
        let mut shed = a.admit(v4(10, 0, 0, 2)).unwrap();
        assert_eq!(a.admit_guest(&mut shed), Err(Refusal::Shed));
        a.set_shedding(false);
        a.set_draining(true);
        assert_eq!(a.admit_guest(&mut shed), Err(Refusal::Draining));
        assert_eq!(a.guests(), 1);
        let none = Admission::with_guests(&limits(), &guests(0, 2), HTTP);
        let mut c = none.admit(v4(10, 0, 0, 3)).unwrap();
        assert_eq!(
            none.admit_guest(&mut c),
            Err(Refusal::GuestCap),
            "0 turns guests away"
        );
    }

    /// Admits a connection whose first plain HTTP request was read.
    fn http(a: &Arc<Admission>, ip: IpAddr) -> Result<Admitted, Refusal> {
        let mut admitted = a.admit(ip)?;
        admitted.finish_handshake();
        a.admit_http(&mut admitted)?;
        Ok(admitted)
    }

    #[test]
    fn http_connections_have_their_own_cap_and_release_on_upgrade_or_drop() {
        let lim = Limits {
            per_ip_sockets: 100,
            ..limits()
        };
        let a = Admission::with_guests(&lim, &guests(10, 10), 3);
        let ip = v4(10, 0, 0, 1);
        let mut held: Vec<_> = (0..3).map(|_| http(&a, ip).unwrap()).collect();
        a.admit_http(&mut held[0]).unwrap();
        assert_eq!(a.http_conns(), 3, "asking twice is free");
        assert_eq!(http(&a, ip).err(), Some(Refusal::HttpCap));
        assert_eq!(a.http_conns(), 3, "a refusal rolls its count back");
        assert_eq!(a.open(), 3, "the refused connection was dropped");
        // An upgrade (a guest here) no longer counts as HTTP: a slot comes free.
        a.admit_guest(&mut held[0]).unwrap();
        held[0].end_http();
        held[0].end_http();
        assert_eq!((a.http_conns(), a.guests()), (2, 1));
        held.push(http(&a, ip).unwrap());
        drop(held);
        assert_eq!((a.http_conns(), a.guests(), a.open()), (0, 0, 0));
    }

    #[test]
    fn guests_and_http_at_their_caps_never_take_the_players_sockets() {
        // As `Config::validate` requires: guests, HTTP and the handshake budget fit in the cap.
        let lim = Limits {
            max_sockets: 70,
            per_ip_sockets: 1_000,
            handshake_concurrency: 20,
            handshakes_per_net: 1_000,
            ..limits()
        };
        let a = Admission::with_guests(&lim, &guests(40, 1_000), 10);
        // Crowds of guests and of browsers far larger than the caps: the refused ones are
        // dropped at once.
        let mut crowd = Vec::new();
        for n in 0..200u8 {
            if let Ok(g) = guest(&a, v4(10, 1, 0, n)) {
                crowd.push(g);
            }
            if let Ok(h) = http(&a, v4(10, 3, 0, n)) {
                crowd.push(h);
            }
        }
        assert_eq!(crowd.len(), 50);
        // Every other slot of the socket cap still admits players, handshake budget included.
        let players: Vec<_> = (0..20u8)
            .map(|n| {
                let mut p = a.admit(v4(10, 2, 0, n)).unwrap();
                p.finish_handshake();
                p
            })
            .collect();
        assert_eq!(players.len(), 20);
        assert_eq!(a.open(), lim.max_sockets);
    }

    #[test]
    fn pairing_keys_name_the_ipv4_address_or_ipv6_64_and_the_device_never_zero() {
        let a = Admission::new(&Limits {
            per_ip_sockets: 100,
            ..limits()
        });
        let v6 = |s: &str| IpAddr::V6(s.parse().unwrap());
        let key = |ip: IpAddr| a.admit(ip).unwrap().pairing_key();
        // IPv4 by the exact address (an IPv4-mapped address is IPv4), never by the /24.
        assert_eq!(key(v4(10, 1, 2, 3)), key(v4(10, 1, 2, 3)));
        assert_eq!(key(v4(10, 1, 2, 3)), key(v6("::ffff:10.1.2.3")));
        assert_ne!(key(v4(10, 1, 2, 3)), key(v4(10, 1, 2, 200)));
        assert_ne!(key(v4(10, 1, 2, 3)), key(v4(10, 1, 3, 3)));
        // IPv6 by the /64.
        assert_eq!(key(v6("2001:db8:1:1::1")), key(v6("2001:db8:1:1:ffff::2")));
        assert_ne!(key(v6("2001:db8:1:1::1")), key(v6("2001:db8:1:2::1")));
        assert_ne!(key(v4(10, 1, 2, 3)), 0);
        // The salt is per boot: another instance keys the same network differently.
        let b = Admission::new(&limits());
        assert_ne!(
            key(v4(10, 1, 2, 3)),
            b.admit(v4(10, 1, 2, 3)).unwrap().pairing_key()
        );
        assert_eq!(a.device_key("phone-1"), a.device_key("phone-1"));
        assert_ne!(a.device_key("phone-1"), a.device_key("phone-2"));
        assert_ne!(a.device_key("phone-1"), b.device_key("phone-1"));
        assert_ne!(a.device_key("x"), 0);
    }
}
