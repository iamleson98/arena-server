//! Tickets and resume tokens (`docs/ARCHITECTURE.md` §8, D-07, D-11, `docs/PROTOCOL.md`
//! "Socket lifecycle").
//!
//! Identity is external: the portal signs a short-lived **ticket** (PASETO v4.public, Ed25519,
//! the `kid` of the signing key in the footer) and the client sends it as the first WebSocket
//! frame. After a good ticket the server hands out a **resume token** (HMAC-SHA256, 15 min) so
//! a reconnect storm does not need the portal.
//!
//! # Ticket claims
//!
//! | claim | type | rule |
//! |---|---|---|
//! | `sub` | string | decimal user id, canonical (no sign, no leading zero), `1..=2^53-1` ([`MAX_USER_ID`]) |
//! | `name` | string | 1 to 20 characters of [`sanitise_name`]'s charset, NFC |
//! | `rh` | number, optional | rating hint, rounded and clamped to 400..=4000, default 1500; it seeds a **new** user only |
//! | `iat`, `exp` | RFC 3339 string | `exp > iat`, `exp - iat <= 60 s`, strict form `YYYY-MM-DDTHH:MM:SS[.f]Z` or `+HH:MM` |
//! | `jti` | string | 32 lowercase hex digits (128 bit), single use |
//! | `aud` | string | exactly `arena-ws` |
//! | `dh` | string, optional | device hash from the portal, 1 to 64 of `A-Z a-z 0-9 _ -` ([`Device`]); rated pools never pair two seeks with the same one (D-60). Carried into the resume token, never logged |
//!
//! # Clock rules
//!
//! The portal and this server may disagree by up to the configured skew (default 5 s). A ticket
//! is accepted while `iat <= now + skew` and `now <= exp + skew`; its `jti` is remembered until
//! `exp + skew`. `iat` earlier than `boot - 5 s` is refused: the replay set is lost at restart,
//! so a ticket issued before the restart could be replayed.
//!
//! # Errors
//!
//! Every failure is a [`Reject`], which only feeds a metrics label. The socket layer answers
//! them with the same close code, 4401, except [`Reject::ReplayFull`] (4503: the server is
//! busy, the ticket is fine) and [`Reject::Revoked`] (4403: the user is on the deny list).

use std::borrow::Cow;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fmt;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use arc_swap::ArcSwap;
use arena_core::glicko2::{RATING_FLOOR, RATING_MAX};
use hmac::{Hmac, KeyInit, Mac};
use pasetors::Public;
use pasetors::keys::{AsymmetricKeyPair, AsymmetricPublicKey, AsymmetricSecretKey, Generate};
use pasetors::token::UntrustedToken;
use pasetors::version4::{PublicToken, V4};
use rand::RngExt;
use serde::Deserialize;
use sha2::Sha256;
use thiserror::Error;

use crate::config::{AuthConfig, KeyEntry};

/// The only accepted audience of a ticket.
pub const AUDIENCE: &str = "arena-ws";
/// Longest accepted `exp - iat`.
pub const MAX_TICKET_LIFETIME_MS: u64 = 60_000;
/// A ticket issued more than this long before boot is refused.
pub const BOOT_GRACE_MS: u64 = 5_000;
/// Largest accepted user id, `2^53 - 1`: the portal is a JavaScript program, whose numbers are
/// exact only up to here, so a larger id could not have been issued faithfully.
pub const MAX_USER_ID: u64 = (1 << 53) - 1;
/// Most characters in a display name.
pub const MAX_NAME_CHARS: usize = 20;
/// Most characters in a device hash (`dh`).
pub const MAX_DEVICE_CHARS: usize = 64;
/// Rating hint of a ticket without `rh`.
pub const DEFAULT_RATING_HINT: i16 = 1500;
const MAX_TOKEN_BYTES: usize = 1536;
const MAX_FOOTER_BYTES: usize = 128;
const MAX_KID_BYTES: usize = 64;
const REPLAY_SHARDS: usize = 16;
/// A resume token without a device; [`RESUME_VERSION_DEVICE`] appends one (length byte, then
/// the `dh` text) after the name. Both are accepted, so a token issued before the device
/// existed still resumes.
const RESUME_VERSION: u8 = 1;
const RESUME_VERSION_DEVICE: u8 = 2;
const RESUME_PREFIX: &str = "r1.";
const RESUME_DOMAIN: &[u8] = b"arena-resume-v1";
const RESUME_FIXED: usize = 1 + 8 + 8 + 8 + 2 + 16 + 1;
const MAC_LEN: usize = 32;

type HmacSha256 = Hmac<Sha256>;

/// Why an authentication attempt failed. Used as a metrics label only; the client always gets
/// the same close code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Reject {
    /// No frame arrived within the first-frame timeout, or the peer vanished.
    NoFrame,
    /// The first frame was not a text frame of the form `{"t":"auth","d":{...}}`.
    BadFrame,
    /// Not a PASETO v4.public token, bad base64, footer or payload JSON, wrong field types.
    Malformed,
    UnknownKid,
    /// Signature does not verify.
    Signature,
    Expired,
    /// `iat` is in the future beyond the skew.
    NotYetValid,
    /// `exp - iat` above 60 s.
    TooLong,
    Audience,
    /// `iat` before boot minus 5 s.
    BeforeBoot,
    /// A claim is missing or violates its rule (sub, name, jti, times).
    Claims,
    Replay,
    /// The replay set is full.
    ReplayFull,
    ResumeMalformed,
    ResumeMac,
    ResumeExpired,
    /// The user is on the deny list ([`Revocations`]).
    Revoked,
}

impl Reject {
    pub const ALL: [Reject; 17] = [
        Reject::NoFrame,
        Reject::BadFrame,
        Reject::Malformed,
        Reject::UnknownKid,
        Reject::Signature,
        Reject::Expired,
        Reject::NotYetValid,
        Reject::TooLong,
        Reject::Audience,
        Reject::BeforeBoot,
        Reject::Claims,
        Reject::Replay,
        Reject::ReplayFull,
        Reject::ResumeMalformed,
        Reject::ResumeMac,
        Reject::ResumeExpired,
        Reject::Revoked,
    ];

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn label(self) -> &'static str {
        match self {
            Reject::NoFrame => "no_frame",
            Reject::BadFrame => "bad_frame",
            Reject::Malformed => "malformed",
            Reject::UnknownKid => "unknown_kid",
            Reject::Signature => "signature",
            Reject::Expired => "expired",
            Reject::NotYetValid => "not_yet_valid",
            Reject::TooLong => "too_long",
            Reject::Audience => "audience",
            Reject::BeforeBoot => "before_boot",
            Reject::Claims => "claims",
            Reject::Replay => "replay",
            Reject::ReplayFull => "replay_full",
            Reject::ResumeMalformed => "resume_malformed",
            Reject::ResumeMac => "resume_mac",
            Reject::ResumeExpired => "resume_expired",
            Reject::Revoked => "revoked",
        }
    }
}

/// Failures while loading keys; never carries key material.
#[derive(Debug, Error)]
pub enum AuthError {
    #[error("cannot read {path}: {source}")]
    Read {
        path: String,
        source: std::io::Error,
    },
    #[error("{0}")]
    Invalid(String),
}

/// A verified user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    pub user: u64,
    pub name: Arc<str>,
    /// Seeds a brand-new user's rating; ignored for a known user.
    pub rating_hint: i16,
    /// The ticket's `dh` claim, when the portal sent one.
    pub device: Option<Device>,
}

/// A device hash from a ticket's `dh` claim: 1 to [`MAX_DEVICE_CHARS`] of `A-Z a-z 0-9 _ -`.
/// The portal derives it from the player's device; the lobby only compares salted keys of it
/// (`Admission::device_key`, D-60). `Debug` never shows it, so it stays out of logs.
#[derive(Clone, PartialEq, Eq)]
pub struct Device(Arc<str>);

impl Device {
    /// The device hash if `raw` follows the rule above.
    pub fn parse(raw: &str) -> Option<Self> {
        let valid = (1..=MAX_DEVICE_CHARS).contains(&raw.len())
            && raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        valid.then(|| Self(Arc::from(raw)))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Device {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Device(..)")
    }
}

/// A verified identity plus when its chain of logins began (the original ticket's check time).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
    pub identity: Identity,
    pub born_ms: u64,
}

/// A resume token as sent to the client.
#[derive(Clone, PartialEq, Eq)]
pub struct Resume {
    pub token: String,
    pub expires_ms: u64,
}

impl fmt::Debug for Resume {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Resume")
            .field("token", &"***")
            .field("expires_ms", &self.expires_ms)
            .finish()
    }
}

// ---- encodings --------------------------------------------------------------------------

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 15)]));
    }
    out
}

fn hex_nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

/// Strict lowercase hex; `None` for odd length or any other character.
pub(crate) fn hex_decode(text: &str) -> Option<Vec<u8>> {
    let (pairs, rest) = text.as_bytes().as_chunks::<2>();
    if !rest.is_empty() {
        return None;
    }
    pairs
        .iter()
        .map(|[hi, lo]| Some(hex_nibble(*hi)? << 4 | hex_nibble(*lo)?))
        .collect()
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        _ => 28,
    }
}

/// Parses the strict RFC 3339 form `YYYY-MM-DDTHH:MM:SS[.f{1,9}](Z|+HH:MM|-HH:MM)` into Unix
/// milliseconds (fractions beyond milliseconds are cut). Years 1970 to 9999; no leap second.
pub fn parse_rfc3339_ms(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    let digit = |i: usize| {
        b.get(i)
            .filter(|c| c.is_ascii_digit())
            .map(|c| i64::from(c - b'0'))
    };
    let num = |from: usize, len: usize| -> Option<i64> {
        (from..from + len).try_fold(0i64, |acc, i| Some(acc * 10 + digit(i)?))
    };
    let at = |i: usize, c: u8| b.get(i) == Some(&c);
    if !(at(4, b'-') && at(7, b'-') && at(10, b'T') && at(13, b':') && at(16, b':')) {
        return None;
    }
    let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (hour, minute, second) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut i = 19;
    let mut millis = 0i64;
    if at(i, b'.') {
        i += 1;
        let start = i;
        while digit(i).is_some() {
            i += 1;
        }
        let digits = i - start;
        if digits == 0 || digits > 9 {
            return None;
        }
        for k in 0..3 {
            millis = millis * 10 + if k < digits { digit(start + k)? } else { 0 };
        }
    }
    let offset_s = match b.get(i)? {
        b'Z' => {
            i += 1;
            0
        }
        sign @ (b'+' | b'-') => {
            let (oh, om) = (num(i + 1, 2)?, num(i + 4, 2)?);
            if !at(i + 3, b':') || oh > 23 || om > 59 {
                return None;
            }
            i += 6;
            let secs = oh * 3600 + om * 60;
            if *sign == b'+' { secs } else { -secs }
        }
        _ => return None,
    };
    if i != b.len() {
        return None;
    }
    let secs =
        days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset_s;
    u64::try_from(secs)
        .ok()?
        .checked_mul(1000)?
        .checked_add(millis as u64)
}

/// `2026-12-02T10:00:00.123Z` for Unix milliseconds (UTC).
pub fn format_rfc3339_ms(ms: u64) -> String {
    let secs = i64::try_from(ms / 1000).unwrap_or(i64::MAX / 2);
    let (year, month, day) = civil_from_days(secs.div_euclid(86_400));
    let in_day = secs.rem_euclid(86_400);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3600,
        in_day % 3600 / 60,
        in_day % 60,
        ms % 1000
    )
}

// ---- names ------------------------------------------------------------------------------

/// Why a display name was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NameError {
    Empty,
    TooLong,
    /// A character outside the allowed set, or an invisible one.
    BadChar,
    /// Leading, trailing or doubled space.
    BadSpacing,
}

/// Letters that render as blank: they pass `char::is_alphanumeric` but must not be allowed.
fn is_blank_alphabetic(c: char) -> bool {
    matches!(
        c,
        '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}' | '\u{3164}' | '\u{FFA0}'
    )
}

/// Checks and returns a display name.
///
/// Allowed: 1 to [`MAX_NAME_CHARS`] characters, each a Unicode letter or digit
/// (`char::is_alphanumeric`), or one of `space _ - .`; no leading, trailing or doubled space.
/// That excludes controls, line and paragraph separators, bidirectional overrides and isolates,
/// zero-width characters, byte order marks and every combining mark, so names must arrive in
/// Unicode NFC (Vietnamese is precomposed); the portal normalises, this check does not.
/// Look-alike letters from different scripts are not detected.
pub fn sanitise_name(raw: &str) -> Result<Arc<str>, NameError> {
    let mut chars = 0usize;
    let mut previous_space = true;
    for c in raw.chars() {
        chars += 1;
        if chars > MAX_NAME_CHARS {
            return Err(NameError::TooLong);
        }
        let allowed = if c.is_ascii() {
            c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.')
        } else {
            c.is_alphanumeric() && !is_blank_alphabetic(c)
        };
        if !allowed {
            return Err(NameError::BadChar);
        }
        if c == ' ' && previous_space {
            return Err(NameError::BadSpacing);
        }
        previous_space = c == ' ';
    }
    if chars == 0 {
        return Err(NameError::Empty);
    }
    if previous_space {
        return Err(NameError::BadSpacing);
    }
    Ok(Arc::from(raw))
}

fn clamp_rating_hint(raw: Option<f64>) -> i16 {
    let Some(raw) = raw else {
        return DEFAULT_RATING_HINT;
    };
    if !raw.is_finite() {
        return DEFAULT_RATING_HINT;
    }
    let low = RATING_FLOOR;
    let high = RATING_MAX;
    // In range after the clamp, so the cast cannot truncate.
    raw.round().clamp(low, high) as i16
}

fn parse_user_id(text: &str) -> Option<u64> {
    let canonical = !text.is_empty()
        && text.len() <= 20
        && text.bytes().all(|c| c.is_ascii_digit())
        && (text == "0" || !text.starts_with('0'));
    canonical
        .then(|| text.parse::<u64>().ok())
        .flatten()
        .filter(|u| (1..=MAX_USER_ID).contains(u))
}

fn parse_jti(text: &str) -> Option<u128> {
    if text.len() != 32 {
        return None;
    }
    let raw = hex_decode(text)?;
    Some(u128::from_be_bytes(raw.try_into().ok()?))
}

// ---- keyring ----------------------------------------------------------------------------

/// Trusted portal public keys by `kid`.
#[derive(Default)]
pub struct Keyring {
    keys: HashMap<Box<str>, AsymmetricPublicKey<V4>>,
}

impl fmt::Debug for Keyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut kids: Vec<&str> = self.keys.keys().map(|k| &**k).collect();
        kids.sort_unstable();
        f.debug_struct("Keyring").field("kids", &kids).finish()
    }
}

fn valid_kid(kid: &str) -> bool {
    !kid.is_empty()
        && kid.len() <= MAX_KID_BYTES
        && kid
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

impl Keyring {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `kid` with a raw 32-byte Ed25519 public key.
    pub fn insert(&mut self, kid: &str, public_key: &[u8]) -> Result<(), AuthError> {
        if !valid_kid(kid) {
            return Err(AuthError::Invalid(format!(
                "kid {kid:?} must be 1 to {MAX_KID_BYTES} of A-Z a-z 0-9 . _ -"
            )));
        }
        let key = AsymmetricPublicKey::<V4>::from(public_key)
            .map_err(|_| AuthError::Invalid(format!("public key of kid {kid} is not 32 bytes")))?;
        if self.keys.insert(kid.into(), key).is_some() {
            return Err(AuthError::Invalid(format!("duplicate kid {kid}")));
        }
        Ok(())
    }

    pub fn from_entries(entries: &[KeyEntry]) -> Result<Self, AuthError> {
        let mut ring = Self::new();
        for entry in entries {
            let raw = hex_decode(&entry.public_key.to_ascii_lowercase()).ok_or_else(|| {
                AuthError::Invalid(format!("public key of kid {} is not hex", entry.kid))
            })?;
            ring.insert(&entry.kid, &raw)?;
        }
        if ring.keys.is_empty() {
            return Err(AuthError::Invalid(
                "auth.keys is empty: no ticket could ever be verified".to_owned(),
            ));
        }
        Ok(ring)
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

/// The HMAC key of resume tokens, with the previous one accepted during a rotation.
pub struct ResumeKeys {
    current: Vec<u8>,
    previous: Option<Vec<u8>>,
}

impl fmt::Debug for ResumeKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ResumeKeys(***)")
    }
}

impl ResumeKeys {
    /// Keys must be at least 32 bytes.
    pub fn new(current: Vec<u8>, previous: Option<Vec<u8>>) -> Result<Self, AuthError> {
        let short = |k: &[u8]| k.len() < 32;
        if short(&current) || previous.as_deref().is_some_and(short) {
            return Err(AuthError::Invalid(
                "resume key must be at least 32 bytes (64 hex characters)".to_owned(),
            ));
        }
        Ok(Self { current, previous })
    }

    fn read_key(path: &Path) -> Result<Vec<u8>, AuthError> {
        let text = std::fs::read_to_string(path).map_err(|source| AuthError::Read {
            path: path.display().to_string(),
            source,
        })?;
        hex_decode(&text.trim().to_ascii_lowercase()).ok_or_else(|| {
            AuthError::Invalid(format!(
                "{} must contain hex characters only",
                path.display()
            ))
        })
    }

    pub fn from_files(cfg: &AuthConfig) -> Result<Self, AuthError> {
        let current = Self::read_key(&cfg.resume_key_file)?;
        let previous = cfg
            .resume_key_previous_file
            .as_deref()
            .map(Self::read_key)
            .transpose()?;
        Self::new(current, previous)
    }
}

fn resume_mac(key: &[u8], payload: &[u8]) -> Option<HmacSha256> {
    let mut mac = HmacSha256::new_from_slice(key).ok()?;
    mac.update(RESUME_DOMAIN);
    mac.update(payload);
    Some(mac)
}

// ---- replay set -------------------------------------------------------------------------

#[derive(Default)]
struct ReplayShard {
    seen: HashSet<u128>,
    /// `(valid_until_ms, jti)`, earliest first; pruned from the front on every insert.
    expiry: BinaryHeap<Reverse<(u64, u128)>>,
}

/// Ticket ids seen until they can no longer be accepted. Pruned by time on insert and by
/// [`ReplaySet::prune`]; no per-entry timer. Capped: beyond the cap new tickets are refused.
pub struct ReplaySet {
    shards: Box<[Mutex<ReplayShard>]>,
    len: AtomicUsize,
    cap: usize,
}

impl ReplaySet {
    pub fn new(cap: usize) -> Self {
        Self {
            shards: (0..REPLAY_SHARDS).map(|_| Mutex::default()).collect(),
            len: AtomicUsize::new(0),
            cap,
        }
    }

    fn lock(shard: &Mutex<ReplayShard>) -> MutexGuard<'_, ReplayShard> {
        shard.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn drop_expired(&self, shard: &mut ReplayShard, now_ms: u64) {
        while let Some(&Reverse((until, jti))) = shard.expiry.peek() {
            if until > now_ms {
                break;
            }
            shard.expiry.pop();
            if shard.seen.remove(&jti) {
                self.len.fetch_sub(1, Ordering::Relaxed);
            }
        }
    }

    /// Records `jti` until `valid_until_ms`; refuses a repeat or a full set.
    pub fn insert(&self, jti: u128, valid_until_ms: u64, now_ms: u64) -> Result<(), Reject> {
        let mut shard = Self::lock(&self.shards[(jti as usize) % REPLAY_SHARDS]);
        self.drop_expired(&mut shard, now_ms);
        if shard.seen.contains(&jti) {
            return Err(Reject::Replay);
        }
        if self.len.fetch_add(1, Ordering::Relaxed) >= self.cap {
            self.len.fetch_sub(1, Ordering::Relaxed);
            return Err(Reject::ReplayFull);
        }
        shard.seen.insert(jti);
        shard.expiry.push(Reverse((valid_until_ms, jti)));
        Ok(())
    }

    /// Drops every entry that expired by `now_ms` (the housekeeping tick calls this).
    pub fn prune(&self, now_ms: u64) {
        for shard in &self.shards {
            self.drop_expired(&mut Self::lock(shard), now_ms);
        }
    }

    pub fn len(&self) -> usize {
        self.len.load(Ordering::Relaxed)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

// ---- deny list --------------------------------------------------------------------------

/// The deny list holds its cap of live entries; the operator must clear one or wait.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("the revocation list is full")]
pub struct RevocationsFull;

/// Users refused at login until a given time (an operator's ban or kick). [`Auth`] checks it for
/// every ticket and resume token; the sockets a user already holds are closed by
/// `ConnCtx::revoke_user`. This is the fast path: the admin API also persists every change in
/// the store's `ban` table, which `startup` loads into it before the listener opens (D-63).
///
/// Bounded: an entry past its time is dropped by [`Revocations::prune`] and, when the list is
/// full, by [`Revocations::revoke`] before it refuses a new user.
pub struct Revocations {
    until: Mutex<HashMap<u64, u64>>,
    len: AtomicUsize,
    cap: usize,
}

impl Revocations {
    pub fn new(cap: usize) -> Self {
        Self {
            until: Mutex::new(HashMap::new()),
            len: AtomicUsize::new(0),
            cap: cap.max(1),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<u64, u64>> {
        self.until.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Refuses `user` until `until_ms` (Unix milliseconds; `u64::MAX` is for good), replacing an
    /// earlier entry of the same user. An `until_ms` not after `now_ms` clears the user.
    pub fn revoke(&self, user: u64, until_ms: u64, now_ms: u64) -> Result<(), RevocationsFull> {
        let mut map = self.lock();
        if until_ms <= now_ms {
            map.remove(&user);
        } else {
            if !map.contains_key(&user) && map.len() >= self.cap {
                map.retain(|_, until| *until > now_ms);
                if map.len() >= self.cap {
                    self.len.store(map.len(), Ordering::Relaxed);
                    return Err(RevocationsFull);
                }
            }
            map.insert(user, until_ms);
        }
        self.len.store(map.len(), Ordering::Relaxed);
        Ok(())
    }

    /// Lifts the ban of `user`; whether there was one.
    pub fn clear(&self, user: u64) -> bool {
        let mut map = self.lock();
        let was = map.remove(&user).is_some();
        self.len.store(map.len(), Ordering::Relaxed);
        was
    }

    /// Is `user` refused at `now_ms`? Takes no lock while the list is empty (the normal case).
    pub fn is_revoked(&self, user: u64, now_ms: u64) -> bool {
        if self.len.load(Ordering::Relaxed) == 0 {
            return false;
        }
        self.lock().get(&user).is_some_and(|&until| until > now_ms)
    }

    /// Drops the entries that ended by `now_ms` (the housekeeping tick calls this).
    pub fn prune(&self, now_ms: u64) {
        let mut map = self.lock();
        map.retain(|_, until| *until > now_ms);
        self.len.store(map.len(), Ordering::Relaxed);
    }

    pub fn len(&self) -> usize {
        self.len.load(Ordering::Relaxed)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Most live entries the list holds.
    pub fn cap(&self) -> usize {
        self.cap
    }

    /// Puts a stored ban on the list at start (D-63), past the cap if need be: a stored ban is
    /// never dropped. While the list is over its cap, [`Revocations::revoke`] refuses new users
    /// (replacing an existing entry still works).
    pub fn load(&self, user: u64, until_ms: u64, now_ms: u64) {
        if until_ms <= now_ms {
            return;
        }
        let mut map = self.lock();
        map.insert(user, until_ms);
        self.len.store(map.len(), Ordering::Relaxed);
    }
}

// ---- the verifier -----------------------------------------------------------------------

#[derive(Deserialize)]
struct Footer<'a> {
    kid: &'a str,
}

#[derive(Deserialize)]
struct TicketClaims<'a> {
    sub: &'a str,
    #[serde(borrow)]
    name: Cow<'a, str>,
    rh: Option<f64>,
    iat: &'a str,
    exp: &'a str,
    jti: &'a str,
    aud: &'a str,
    #[serde(borrow)]
    dh: Option<&'a str>,
}

/// Keyring and resume keys that were read and validated but are not in use yet
/// ([`Auth::prepare`], [`Auth::install`]).
pub struct PreparedKeys {
    keyring: Keyring,
    resume: ResumeKeys,
}

/// Verifies tickets and resume tokens. Keys can be swapped at runtime (SIGHUP); the replay set,
/// the deny list and the boot stamp stay.
pub struct Auth {
    keyring: ArcSwap<Keyring>,
    resume: ArcSwap<ResumeKeys>,
    replay: ReplaySet,
    revocations: Revocations,
    boot_ms: u64,
    skew_ms: u64,
    resume_ttl_ms: u64,
    resume_max_session_ms: u64,
    resume_refresh_ms: u64,
}

impl Auth {
    /// `boot_ms` is the wall clock at process start.
    pub fn new(keyring: Keyring, resume: ResumeKeys, boot_ms: u64, cfg: &AuthConfig) -> Self {
        Self {
            keyring: ArcSwap::from_pointee(keyring),
            resume: ArcSwap::from_pointee(resume),
            replay: ReplaySet::new(cfg.replay_cap),
            revocations: Revocations::new(cfg.revocation_cap),
            boot_ms,
            skew_ms: cfg.clock_skew_ms,
            resume_ttl_ms: cfg.resume_ttl_ms,
            resume_max_session_ms: cfg.resume_max_session_ms,
            resume_refresh_ms: cfg.resume_refresh_ms,
        }
    }

    /// Builds the verifier from the keyring in `cfg` and the resume key files.
    pub fn from_config(cfg: &AuthConfig, boot_ms: u64) -> Result<Self, AuthError> {
        let PreparedKeys { keyring, resume } = Self::prepare(cfg)?;
        Ok(Self::new(keyring, resume, boot_ms, cfg))
    }

    /// Reads and validates the keyring and the resume key files without installing them: the
    /// first half of a reload, so a caller can validate everything it reloads before it swaps
    /// any of it.
    pub fn prepare(cfg: &AuthConfig) -> Result<PreparedKeys, AuthError> {
        Ok(PreparedKeys {
            keyring: Keyring::from_entries(&cfg.keys)?,
            resume: ResumeKeys::from_files(cfg)?,
        })
    }

    /// Installs prepared keys. Cannot fail.
    pub fn install(&self, keys: PreparedKeys) {
        self.keyring.store(Arc::new(keys.keyring));
        self.resume.store(Arc::new(keys.resume));
    }

    /// Re-reads keyring and resume keys (SIGHUP). On error nothing changes.
    pub fn reload(&self, cfg: &AuthConfig) -> Result<(), AuthError> {
        self.install(Self::prepare(cfg)?);
        Ok(())
    }

    pub fn replay(&self) -> &ReplaySet {
        &self.replay
    }

    /// The deny list (slice 7's admin route fills it through `ConnCtx::revoke_user`).
    pub fn revocations(&self) -> &Revocations {
        &self.revocations
    }

    /// A socket gets a fresh resume token on a heartbeat once its token is this old.
    pub fn resume_refresh_ms(&self) -> u64 {
        self.resume_refresh_ms
    }

    /// Verifies a ticket at `now_ms` (Unix milliseconds) and records its `jti`.
    pub fn verify_ticket(&self, token: &str, now_ms: u64) -> Result<Identity, Reject> {
        if token.len() > MAX_TOKEN_BYTES {
            return Err(Reject::Malformed);
        }
        let untrusted =
            UntrustedToken::<Public, V4>::try_from(token).map_err(|_| Reject::Malformed)?;
        let footer_bytes = untrusted.untrusted_footer();
        if footer_bytes.is_empty() || footer_bytes.len() > MAX_FOOTER_BYTES {
            return Err(Reject::Malformed);
        }
        let footer: Footer = serde_json::from_slice(footer_bytes).map_err(|_| Reject::Malformed)?;
        let keyring = self.keyring.load();
        let key = keyring.keys.get(footer.kid).ok_or(Reject::UnknownKid)?;
        // The footer is untrusted until the signature (which covers it) verifies.
        let trusted = PublicToken::verify(key, &untrusted, Some(footer_bytes), None)
            .map_err(|_| Reject::Signature)?;
        let claims: TicketClaims =
            serde_json::from_str(trusted.payload()).map_err(|_| Reject::Malformed)?;

        if claims.aud != AUDIENCE {
            return Err(Reject::Audience);
        }
        let iat = parse_rfc3339_ms(claims.iat).ok_or(Reject::Claims)?;
        let exp = parse_rfc3339_ms(claims.exp).ok_or(Reject::Claims)?;
        if exp <= iat {
            return Err(Reject::Claims);
        }
        if exp - iat > MAX_TICKET_LIFETIME_MS {
            return Err(Reject::TooLong);
        }
        let valid_until = exp.saturating_add(self.skew_ms);
        if now_ms > valid_until {
            return Err(Reject::Expired);
        }
        if iat > now_ms.saturating_add(self.skew_ms) {
            return Err(Reject::NotYetValid);
        }
        if iat.saturating_add(BOOT_GRACE_MS) < self.boot_ms {
            return Err(Reject::BeforeBoot);
        }
        let user = parse_user_id(claims.sub).ok_or(Reject::Claims)?;
        if self.revocations.is_revoked(user, now_ms) {
            return Err(Reject::Revoked);
        }
        let name = sanitise_name(&claims.name).map_err(|_| Reject::Claims)?;
        let jti = parse_jti(claims.jti).ok_or(Reject::Claims)?;
        let device = match claims.dh {
            Some(raw) => Some(Device::parse(raw).ok_or(Reject::Claims)?),
            None => None,
        };
        self.replay.insert(jti, valid_until, now_ms)?;
        Ok(Identity {
            user,
            name,
            rating_hint: clamp_rating_hint(claims.rh),
            device,
        })
    }

    /// Issues a resume token for `session`: valid for the configured TTL, never beyond
    /// `born + resume_max_session`. `None` only if the HMAC key is unusable.
    pub fn issue_resume(&self, session: &Session, now_ms: u64) -> Option<Resume> {
        let expires_ms = now_ms
            .saturating_add(self.resume_ttl_ms)
            .min(session.born_ms.saturating_add(self.resume_max_session_ms));
        let name = session.identity.name.as_bytes();
        let device = session
            .identity
            .device
            .as_ref()
            .map(|d| d.as_str().as_bytes());
        let device_len = device.map_or(0, |d| 1 + d.len());
        let mut payload = Vec::with_capacity(RESUME_FIXED + name.len() + device_len + MAC_LEN);
        payload.push(if device.is_some() {
            RESUME_VERSION_DEVICE
        } else {
            RESUME_VERSION
        });
        payload.extend_from_slice(&session.identity.user.to_be_bytes());
        payload.extend_from_slice(&session.born_ms.to_be_bytes());
        payload.extend_from_slice(&expires_ms.to_be_bytes());
        payload.extend_from_slice(&session.identity.rating_hint.to_be_bytes());
        let nonce: [u8; 16] = rand::rng().random();
        payload.extend_from_slice(&nonce);
        payload.push(u8::try_from(name.len()).ok()?);
        payload.extend_from_slice(name);
        if let Some(device) = device {
            payload.push(u8::try_from(device.len()).ok()?);
            payload.extend_from_slice(device);
        }
        let tag = resume_mac(&self.resume.load().current, &payload)?
            .finalize()
            .into_bytes();
        payload.extend_from_slice(&tag);
        Some(Resume {
            token: format!("{RESUME_PREFIX}{}", hex_encode(&payload)),
            expires_ms,
        })
    }

    /// Verifies a resume token at `now_ms`. The MAC is compared in constant time against the
    /// current key, then the previous one.
    pub fn verify_resume(&self, token: &str, now_ms: u64) -> Result<Session, Reject> {
        let hex = token
            .strip_prefix(RESUME_PREFIX)
            .filter(|_| token.len() <= MAX_TOKEN_BYTES)
            .ok_or(Reject::ResumeMalformed)?;
        let raw = hex_decode(hex).ok_or(Reject::ResumeMalformed)?;
        if raw.len() < RESUME_FIXED + MAC_LEN {
            return Err(Reject::ResumeMalformed);
        }
        let (payload, tag) = raw.split_at(raw.len() - MAC_LEN);
        let keys = self.resume.load();
        let authentic = std::iter::once(keys.current.as_slice())
            .chain(keys.previous.as_deref())
            .any(|key| resume_mac(key, payload).is_some_and(|mac| mac.verify_slice(tag).is_ok()));
        if !authentic {
            return Err(Reject::ResumeMac);
        }
        let field = |from: usize, len: usize| payload.get(from..from + len);
        let u64_at = |from: usize| -> Option<u64> {
            Some(u64::from_be_bytes(field(from, 8)?.try_into().ok()?))
        };
        let parsed = (|| {
            let version = *payload.first()?;
            if version != RESUME_VERSION && version != RESUME_VERSION_DEVICE {
                return None;
            }
            let user = u64_at(1)?;
            let born_ms = u64_at(9)?;
            let exp_ms = u64_at(17)?;
            let rating_hint = i16::from_be_bytes(field(25, 2)?.try_into().ok()?);
            let name_len = usize::from(*payload.get(RESUME_FIXED - 1)?);
            let name_end = RESUME_FIXED + name_len;
            let name = std::str::from_utf8(field(RESUME_FIXED, name_len)?).ok()?;
            let device = if version == RESUME_VERSION_DEVICE {
                let device_len = usize::from(*payload.get(name_end)?);
                if payload.len() != name_end + 1 + device_len {
                    return None;
                }
                Some(Device::parse(
                    std::str::from_utf8(field(name_end + 1, device_len)?).ok()?,
                )?)
            } else {
                if payload.len() != name_end {
                    return None;
                }
                None
            };
            Some((
                user,
                born_ms,
                exp_ms,
                rating_hint,
                sanitise_name(name).ok()?,
                device,
            ))
        })();
        let (user, born_ms, exp_ms, rating_hint, name, device) =
            parsed.ok_or(Reject::ResumeMalformed)?;
        if !(1..=MAX_USER_ID).contains(&user) {
            return Err(Reject::ResumeMalformed);
        }
        if self.revocations.is_revoked(user, now_ms) {
            return Err(Reject::Revoked);
        }
        if now_ms >= exp_ms || now_ms >= born_ms.saturating_add(self.resume_max_session_ms) {
            return Err(Reject::ResumeExpired);
        }
        Ok(Session {
            identity: Identity {
                user,
                name,
                rating_hint,
                device,
            },
            born_ms,
        })
    }
}

// ---- the reference signer ---------------------------------------------------------------

/// The ticket claims to sign. The portal implements this in its own language; this is the
/// reference used by tests and by the load-test bot.
#[derive(Clone, Debug)]
pub struct TicketSpec {
    pub user: u64,
    pub name: String,
    pub rating_hint: Option<f64>,
    pub iat_ms: u64,
    pub exp_ms: u64,
    /// 32 lowercase hex digits.
    pub jti: String,
    pub aud: String,
    /// The `dh` claim (a device hash), sent only when set.
    pub device: Option<String>,
}

impl TicketSpec {
    /// A ticket valid for 30 s from `now_ms` with a random `jti` and the right audience.
    pub fn new(user: u64, name: &str, now_ms: u64) -> Self {
        Self {
            user,
            name: name.to_owned(),
            rating_hint: None,
            iat_ms: now_ms,
            exp_ms: now_ms + 30_000,
            jti: random_jti(),
            aud: AUDIENCE.to_owned(),
            device: None,
        }
    }
}

/// A fresh random 128-bit `jti` as 32 hex digits.
pub fn random_jti() -> String {
    let bytes: [u8; 16] = rand::rng().random();
    hex_encode(&bytes)
}

/// Bytes of an Ed25519 secret key as PASETO v4 keeps it: the seed, then the public key.
pub const SECRET_KEY_BYTES: usize = 64;

/// Signs tickets with an Ed25519 secret key under `kid`.
pub struct TicketSigner {
    kid: String,
    secret: AsymmetricSecretKey<V4>,
}

impl fmt::Debug for TicketSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TicketSigner")
            .field("kid", &self.kid)
            .finish_non_exhaustive()
    }
}

impl TicketSigner {
    /// A new random key pair; returns the signer and the 32-byte public key for the keyring.
    pub fn generate(kid: &str) -> Result<(Self, [u8; 32]), AuthError> {
        let pair = AsymmetricKeyPair::<V4>::generate()
            .map_err(|_| AuthError::Invalid("cannot generate a key pair".to_owned()))?;
        let public: [u8; 32] = pair
            .public
            .as_bytes()
            .try_into()
            .map_err(|_| AuthError::Invalid("public key is not 32 bytes".to_owned()))?;
        Ok((
            Self {
                kid: kid.to_owned(),
                secret: pair.secret,
            },
            public,
        ))
    }

    /// A signer from the 64 bytes of secret key material (the 32-byte seed followed by the
    /// 32-byte public key) that [`TicketSigner::secret_hex`] exports.
    pub fn from_secret(kid: &str, secret: &[u8]) -> Result<Self, AuthError> {
        if secret.len() != SECRET_KEY_BYTES {
            return Err(AuthError::Invalid(format!(
                "the ticket signing key must be {SECRET_KEY_BYTES} bytes ({} hex characters)",
                SECRET_KEY_BYTES * 2
            )));
        }
        if secret[..32].iter().all(|b| *b == 0) {
            return Err(AuthError::Invalid(
                "the ticket signing key is not a valid Ed25519 key".to_owned(),
            ));
        }
        let secret = AsymmetricSecretKey::<V4>::from(secret).map_err(|_| {
            AuthError::Invalid("the ticket signing key is not a valid Ed25519 key".to_owned())
        })?;
        Ok(Self {
            kid: kid.to_owned(),
            secret,
        })
    }

    /// Reads the secret key from a file holding its hex form (what `arena-bot gen-config`
    /// writes). Errors never carry the key.
    pub fn from_secret_file(kid: &str, path: &Path) -> Result<Self, AuthError> {
        let text = std::fs::read_to_string(path).map_err(|source| AuthError::Read {
            path: path.display().to_string(),
            source,
        })?;
        let raw = hex_decode(&text.trim().to_ascii_lowercase()).ok_or_else(|| {
            AuthError::Invalid(format!(
                "{} must contain hex characters only",
                path.display()
            ))
        })?;
        Self::from_secret(kid, &raw)
    }

    /// The secret key material as hex, for writing to a key file with mode 0600. It is the
    /// signing secret: never log or print it.
    pub fn secret_hex(&self) -> String {
        hex_encode(self.secret.as_bytes())
    }

    /// The `kid` this signer writes into the footer.
    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// The same key under another `kid` (to test unknown-kid handling).
    pub fn with_kid(&self, kid: &str) -> Self {
        Self {
            kid: kid.to_owned(),
            secret: self.secret.clone(),
        }
    }

    pub fn sign(&self, spec: &TicketSpec) -> String {
        let mut claims = serde_json::json!({
            "sub": spec.user.to_string(),
            "name": spec.name,
            "iat": format_rfc3339_ms(spec.iat_ms),
            "exp": format_rfc3339_ms(spec.exp_ms),
            "jti": spec.jti,
            "aud": spec.aud,
        });
        if let Some(map) = claims.as_object_mut() {
            if let Some(rh) = spec.rating_hint {
                map.insert("rh".to_owned(), serde_json::json!(rh));
            }
            if let Some(dh) = &spec.device {
                map.insert("dh".to_owned(), serde_json::json!(dh));
            }
        }
        let footer = serde_json::json!({ "kid": self.kid });
        PublicToken::sign(
            &self.secret,
            claims.to_string().as_bytes(),
            Some(footer.to_string().as_bytes()),
            None,
        )
        .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const NOW: u64 = 1_800_000_000_000;
    const BOOT: u64 = NOW - 600_000;

    struct Rig {
        auth: Auth,
        signer: TicketSigner,
    }

    fn cfg() -> AuthConfig {
        AuthConfig::default()
    }

    fn rig_with(cfg: &AuthConfig, boot_ms: u64) -> Rig {
        let (signer, public) = TicketSigner::generate("k1").unwrap();
        let mut ring = Keyring::new();
        ring.insert("k1", &public).unwrap();
        let resume = ResumeKeys::new(vec![7; 32], None).unwrap();
        Rig {
            auth: Auth::new(ring, resume, boot_ms, cfg),
            signer,
        }
    }

    fn rig() -> Rig {
        rig_with(&cfg(), BOOT)
    }

    #[test]
    fn a_signer_rebuilt_from_its_secret_signs_tickets_the_keyring_accepts() {
        let (signer, public) = TicketSigner::generate("k1").unwrap();
        let hex = signer.secret_hex();
        assert_eq!(hex.len(), SECRET_KEY_BYTES * 2);
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("ticket-signing.key");
        std::fs::write(&file, format!("{hex}\n")).unwrap();
        let rebuilt = TicketSigner::from_secret_file("k1", &file).unwrap();
        assert_eq!(rebuilt.kid(), "k1");
        let mut ring = Keyring::new();
        ring.insert("k1", &public).unwrap();
        let auth = Auth::new(
            ring,
            ResumeKeys::new(vec![7; 32], None).unwrap(),
            BOOT,
            &cfg(),
        );
        let id = auth
            .verify_ticket(
                &rebuilt.sign(&TicketSpec::new(77, "rebuilt", NOW)),
                NOW + 1_000,
            )
            .unwrap();
        assert_eq!(id.user, 77);
        assert_eq!(rebuilt.secret_hex(), hex);
    }

    #[test]
    fn a_bad_secret_is_refused_without_echoing_it() {
        for bad in [&[1u8; 63][..], &[0u8; 64][..], &[][..]] {
            let error = TicketSigner::from_secret("k1", bad)
                .unwrap_err()
                .to_string();
            assert!(!error.contains("0101"), "{error}");
        }
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("k");
        std::fs::write(&file, "zzzz-private").unwrap();
        let error = TicketSigner::from_secret_file("k1", &file)
            .unwrap_err()
            .to_string();
        assert!(!error.contains("zzzz"), "{error}");
        assert!(TicketSigner::from_secret_file("k1", &dir.path().join("none")).is_err());
    }

    #[test]
    fn a_valid_ticket_yields_the_identity() {
        let r = rig();
        let mut spec = TicketSpec::new(42, "Nguyễn Văn A", NOW);
        spec.rating_hint = Some(1733.4);
        let id = r
            .auth
            .verify_ticket(&r.signer.sign(&spec), NOW + 1_000)
            .unwrap();
        assert_eq!(id.user, 42);
        assert_eq!(&*id.name, "Nguyễn Văn A");
        assert_eq!(id.rating_hint, 1733);
    }

    /// A ticket the portal's TypeScript signer made (`web/src/lib/server/ticket`), checked in with
    /// its public test key; the portal's own test re-signs the same claims to the same token.
    #[test]
    fn a_ticket_signed_by_the_portal_verifies() {
        #[derive(Deserialize)]
        struct Fixture {
            kid: String,
            public_key: String,
            iat_ms: u64,
            name: String,
            dh: String,
            ticket: String,
        }
        let f: Fixture =
            serde_json::from_str(include_str!("../tests/fixtures/portal-ticket.json")).unwrap();
        let auth = || {
            let mut ring = Keyring::new();
            ring.insert(&f.kid, &hex_decode(&f.public_key).unwrap())
                .unwrap();
            let resume = ResumeKeys::new(vec![7; 32], None).unwrap();
            Auth::new(ring, resume, f.iat_ms - 60_000, &cfg())
        };
        let verifier = auth();
        let id = verifier.verify_ticket(&f.ticket, f.iat_ms + 1_000).unwrap();
        assert_eq!(id.user, 9_007_199_254_740_991);
        assert_eq!(&*id.name, f.name);
        assert_eq!(id.rating_hint, 1500);
        assert_eq!(id.device.as_ref().map(Device::as_str), Some(f.dh.as_str()));
        assert_eq!(
            verifier.verify_ticket(&f.ticket, f.iat_ms + 2_000),
            Err(Reject::Replay)
        );
        assert_eq!(
            auth().verify_ticket(&f.ticket, f.iat_ms + 35_001),
            Err(Reject::Expired)
        );
    }

    #[test]
    fn rating_hint_is_clamped_and_defaults() {
        let r = rig();
        let hint = |rh: Option<f64>| {
            let mut spec = TicketSpec::new(1, "a", NOW);
            spec.rating_hint = rh;
            r.auth
                .verify_ticket(&r.signer.sign(&spec), NOW)
                .unwrap()
                .rating_hint
        };
        assert_eq!(hint(None), 1500);
        assert_eq!(hint(Some(-5000.0)), 400);
        assert_eq!(hint(Some(1.0e9)), 4000);
        assert_eq!(hint(Some(2000.5)), 2001);
        assert_eq!(hint(Some(f64::from(i16::MAX) + 100.0)), 4000);
    }

    #[test]
    fn expiry_skew_and_lifetime() {
        let r = rig();
        let mk = |iat: u64, exp: u64| {
            let mut spec = TicketSpec::new(1, "a", iat);
            spec.exp_ms = exp;
            r.signer.sign(&spec)
        };
        // expired, but inside the skew
        assert!(
            r.auth
                .verify_ticket(&mk(NOW, NOW + 10_000), NOW + 14_000)
                .is_ok()
        );
        assert_eq!(
            r.auth.verify_ticket(&mk(NOW, NOW + 10_000), NOW + 15_001),
            Err(Reject::Expired)
        );
        // issued in the future, inside and beyond the skew
        assert!(
            r.auth
                .verify_ticket(&mk(NOW + 4_000, NOW + 40_000), NOW)
                .is_ok()
        );
        assert_eq!(
            r.auth.verify_ticket(&mk(NOW + 5_001, NOW + 40_000), NOW),
            Err(Reject::NotYetValid)
        );
        // lifetime: exactly 60 s passes, 60.001 s does not
        assert!(r.auth.verify_ticket(&mk(NOW, NOW + 60_000), NOW).is_ok());
        assert_eq!(
            r.auth.verify_ticket(&mk(NOW, NOW + 60_001), NOW),
            Err(Reject::TooLong)
        );
        assert_eq!(
            r.auth.verify_ticket(&mk(NOW, NOW), NOW),
            Err(Reject::Claims),
            "exp must follow iat"
        );
        assert_eq!(
            r.auth.verify_ticket(&mk(NOW, NOW - 1_000), NOW),
            Err(Reject::Claims)
        );
    }

    #[test]
    fn tickets_issued_before_boot_are_refused() {
        let r = rig();
        let mut spec = TicketSpec::new(1, "a", BOOT - 5_001);
        spec.exp_ms = BOOT + 20_000;
        assert_eq!(
            r.auth.verify_ticket(&r.signer.sign(&spec), BOOT + 1_000),
            Err(Reject::BeforeBoot)
        );
        let mut ok = TicketSpec::new(1, "a", BOOT - 5_000);
        ok.exp_ms = BOOT + 20_000;
        assert!(
            r.auth
                .verify_ticket(&r.signer.sign(&ok), BOOT + 1_000)
                .is_ok()
        );
    }

    #[test]
    fn wrong_audience_kid_and_signature() {
        let r = rig();
        let mut spec = TicketSpec::new(1, "a", NOW);
        spec.aud = "arena-api".to_owned();
        assert_eq!(
            r.auth.verify_ticket(&r.signer.sign(&spec), NOW),
            Err(Reject::Audience)
        );
        let good = TicketSpec::new(1, "a", NOW);
        let other_kid = r.signer.with_kid("k2").sign(&good);
        assert_eq!(
            r.auth.verify_ticket(&other_kid, NOW),
            Err(Reject::UnknownKid)
        );
        // Same kid, different key: a stranger cannot forge.
        let (stranger, _) = TicketSigner::generate("k1").unwrap();
        assert_eq!(
            r.auth.verify_ticket(&stranger.sign(&good), NOW),
            Err(Reject::Signature)
        );
        // A flipped bit anywhere in the payload part breaks the signature.
        let token = r.signer.sign(&TicketSpec::new(1, "a", NOW));
        let mut bytes = token.into_bytes();
        let at = bytes.len() / 3;
        bytes[at] = if bytes[at] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(bytes).unwrap();
        assert!(matches!(
            r.auth.verify_ticket(&tampered, NOW),
            Err(Reject::Signature | Reject::Malformed)
        ));
    }

    #[test]
    fn the_footer_is_authenticated() {
        // Swapping the footer of a valid token for another known kid must not verify.
        let (a, pa) = TicketSigner::generate("a").unwrap();
        let (_b, pb) = TicketSigner::generate("b").unwrap();
        let mut ring = Keyring::new();
        ring.insert("a", &pa).unwrap();
        ring.insert("b", &pb).unwrap();
        let auth = Auth::new(
            ring,
            ResumeKeys::new(vec![1; 32], None).unwrap(),
            BOOT,
            &cfg(),
        );
        let token = a.sign(&TicketSpec::new(1, "a", NOW));
        let body = token.rsplit_once('.').unwrap().0;
        let b_footer = a.with_kid("b").sign(&TicketSpec::new(1, "a", NOW));
        let b_footer = b_footer.rsplit_once('.').unwrap().1;
        let forged = format!("{body}.{b_footer}");
        assert_eq!(auth.verify_ticket(&forged, NOW), Err(Reject::Signature));
        assert!(auth.verify_ticket(&token, NOW).is_ok());
    }

    #[test]
    fn replayed_ticket_is_refused_until_it_expires() {
        let r = rig();
        let token = r.signer.sign(&TicketSpec::new(1, "a", NOW));
        assert!(r.auth.verify_ticket(&token, NOW).is_ok());
        assert_eq!(r.auth.verify_ticket(&token, NOW + 1), Err(Reject::Replay));
        assert_eq!(r.auth.replay().len(), 1);
    }

    #[test]
    fn malformed_tokens_are_malformed() {
        let r = rig();
        let long = "a".repeat(MAX_TOKEN_BYTES + 1);
        for t in [
            "",
            "v4.public.",
            "v4.public.AAAA",
            "v4.local.AAAA.AAAA",
            "v3.public.AAAA",
            "garbage",
            long.as_str(),
        ] {
            assert_eq!(
                r.auth.verify_ticket(t, NOW),
                Err(Reject::Malformed),
                "{t:?}"
            );
        }
        // Valid signature, but no footer: refused before the key lookup.
        let (signer, public) = TicketSigner::generate("k1").unwrap();
        let mut ring = Keyring::new();
        ring.insert("k1", &public).unwrap();
        let auth = Auth::new(
            ring,
            ResumeKeys::new(vec![1; 32], None).unwrap(),
            BOOT,
            &cfg(),
        );
        let no_footer = PublicToken::sign(&signer.secret, b"{}", None, None).unwrap();
        assert_eq!(auth.verify_ticket(&no_footer, NOW), Err(Reject::Malformed));
    }

    #[test]
    fn claims_are_validated() {
        let r = rig();
        let ticket = |f: &dyn Fn(&mut TicketSpec)| {
            let mut spec = TicketSpec::new(7, "ok", NOW);
            f(&mut spec);
            r.auth.verify_ticket(&r.signer.sign(&spec), NOW)
        };
        assert_eq!(ticket(&|s| s.user = 0), Err(Reject::Claims));
        assert_eq!(ticket(&|s| s.jti = "abc".into()), Err(Reject::Claims));
        assert_eq!(ticket(&|s| s.jti = "G".repeat(32)), Err(Reject::Claims));
        assert_eq!(
            ticket(&|s| s.jti = "A".repeat(32)),
            Err(Reject::Claims),
            "lowercase only"
        );
        assert_eq!(ticket(&|s| s.name = String::new()), Err(Reject::Claims));
        assert_eq!(ticket(&|s| s.name = "a".repeat(21)), Err(Reject::Claims));
        assert!(ticket(&|s| s.name = "a".repeat(20)).is_ok());
        // dh: optional, 1 to 64 of A-Z a-z 0-9 _ -.
        assert_eq!(ticket(&|_| {}).unwrap().device, None);
        let dh = "Ab9_-".repeat(12) + "Zz09";
        assert_eq!(
            ticket(&|s| s.device = Some(dh.clone())).unwrap().device,
            Device::parse(&dh)
        );
        for bad in ["", "a b", "a.b", "é", "a/b", &"a".repeat(65)] {
            assert_eq!(
                ticket(&|s| s.device = Some(bad.to_owned())),
                Err(Reject::Claims),
                "{bad:?}"
            );
        }
        assert_eq!(
            format!("{:?}", ticket(&|s| s.device = Some("secret-dev".into()))),
            format!("{:?}", ticket(&|s| s.device = Some("other-dev".into()))),
            "Debug never shows the device"
        );
        // sub must be a canonical decimal string
        let (signer, public) = TicketSigner::generate("k1").unwrap();
        let mut ring = Keyring::new();
        ring.insert("k1", &public).unwrap();
        let auth = Auth::new(
            ring,
            ResumeKeys::new(vec![1; 32], None).unwrap(),
            BOOT,
            &cfg(),
        );
        let raw = |sub: serde_json::Value| {
            let claims = serde_json::json!({
                "sub": sub, "name": "x", "iat": format_rfc3339_ms(NOW),
                "exp": format_rfc3339_ms(NOW + 1000), "jti": random_jti(), "aud": AUDIENCE,
            });
            let footer = serde_json::json!({"kid": "k1"});
            PublicToken::sign(
                &signer.secret,
                claims.to_string().as_bytes(),
                Some(footer.to_string().as_bytes()),
                None,
            )
            .unwrap()
        };
        assert_eq!(
            auth.verify_ticket(&raw(serde_json::json!(5)), NOW),
            Err(Reject::Malformed)
        );
        for bad in [
            "05",
            "-5",
            "+5",
            "5.0",
            "",
            "18446744073709551616",
            "0x5",
            " 5",
            // above 2^53 - 1 the portal (JavaScript) could not have issued it exactly
            "9007199254740992",
            "18446744073709551615",
        ] {
            assert_eq!(
                auth.verify_ticket(&raw(bad.into()), NOW),
                Err(Reject::Claims),
                "{bad:?}"
            );
        }
        assert_eq!(
            auth.verify_ticket(&raw("9007199254740991".into()), NOW)
                .unwrap()
                .user,
            MAX_USER_ID
        );
    }

    #[test]
    fn replay_set_cap_and_pruning() {
        let set = ReplaySet::new(3);
        assert!(set.insert(1, 1_000, 0).is_ok());
        assert!(set.insert(2, 2_000, 0).is_ok());
        assert!(set.insert(3, 3_000, 0).is_ok());
        assert_eq!(set.insert(4, 4_000, 0), Err(Reject::ReplayFull));
        assert_eq!(set.insert(1, 1_000, 0), Err(Reject::Replay));
        assert_eq!(set.len(), 3);
        // Time passes: entries free up by time alone, no timers.
        set.prune(1_000);
        assert_eq!(set.len(), 2);
        assert!(set.insert(4, 4_000, 1_000).is_ok());
        assert_eq!(set.len(), 3);
        set.prune(10_000);
        assert!(set.is_empty());
        // An expired id may be seen again (the ticket itself is expired by then).
        assert!(set.insert(1, 20_000, 10_000).is_ok());
    }

    #[test]
    fn replay_cap_is_exact_across_shards() {
        let set = ReplaySet::new(100);
        let mut accepted = 0;
        for jti in 0..1_000u128 {
            if set.insert(jti, 1_000_000, 0).is_ok() {
                accepted += 1;
            }
        }
        assert_eq!(accepted, 100);
        assert_eq!(set.len(), 100);
    }

    fn session(user: u64, name: &str, born: u64) -> Session {
        Session {
            identity: Identity {
                user,
                name: sanitise_name(name).unwrap(),
                rating_hint: 1620,
                device: None,
            },
            born_ms: born,
        }
    }

    #[test]
    fn resume_round_trip_expiry_and_chain_cap() {
        let r = rig();
        let s = session(9, "bob", NOW);
        let t = r.auth.issue_resume(&s, NOW).unwrap();
        assert!(t.token.starts_with("r1."));
        assert_eq!(t.expires_ms, NOW + 900_000);
        assert_eq!(r.auth.verify_resume(&t.token, NOW + 899_999), Ok(s.clone()));
        assert_eq!(
            r.auth.verify_resume(&t.token, NOW + 900_000),
            Err(Reject::ResumeExpired)
        );
        // Refreshing late in a long chain never extends beyond born + 4 h.
        let late = NOW + 4 * 3_600_000 - 60_000;
        let t2 = r.auth.issue_resume(&s, late).unwrap();
        assert_eq!(t2.expires_ms, NOW + 4 * 3_600_000);
        assert_eq!(
            r.auth.verify_resume(&t2.token, NOW + 4 * 3_600_000),
            Err(Reject::ResumeExpired)
        );
        // The nonce makes every token different.
        assert_ne!(r.auth.issue_resume(&s, NOW).unwrap().token, t.token);
    }

    #[test]
    fn resume_carries_the_device_and_accepts_tokens_without_one() {
        let r = rig();
        let mut s = session(9, "bob", NOW);
        s.identity.device = Device::parse(&"d".repeat(MAX_DEVICE_CHARS));
        let t = r.auth.issue_resume(&s, NOW).unwrap().token;
        assert_eq!(r.auth.verify_resume(&t, NOW), Ok(s.clone()));
        // Version 2 and its device byte are covered by the MAC like everything else.
        for i in RESUME_PREFIX.len()..t.len() {
            let mut bytes = t.clone().into_bytes();
            bytes[i] = if bytes[i] == b'0' { b'1' } else { b'0' };
            let tampered = String::from_utf8(bytes).unwrap();
            assert!(r.auth.verify_resume(&tampered, NOW).is_err(), "digit {i}");
        }
        // Without a device the token is version 1, as before the device existed.
        let plain = session(9, "bob", NOW);
        let t1 = r.auth.issue_resume(&plain, NOW).unwrap().token;
        assert!(t1.starts_with("r1.01"), "version byte 1");
        assert!(t.starts_with("r1.02"), "version byte 2");
        assert_eq!(r.auth.verify_resume(&t1, NOW), Ok(plain));
        // A well-signed version 1 payload with a device tail, or a version 2 payload without
        // one, is malformed.
        let resign = |payload: &[u8]| {
            let tag = resume_mac(&[7; 32], payload)
                .unwrap()
                .finalize()
                .into_bytes();
            format!("{RESUME_PREFIX}{}{}", hex_encode(payload), hex_encode(&tag))
        };
        let raw = |token: &str| {
            let raw = hex_decode(&token[RESUME_PREFIX.len()..]).unwrap();
            raw[..raw.len() - MAC_LEN].to_vec()
        };
        assert_eq!(r.auth.verify_resume(&resign(&raw(&t)), NOW), Ok(s));
        let mut v1_tail = raw(&t);
        v1_tail[0] = RESUME_VERSION;
        let mut v2_bare = raw(&t1);
        v2_bare[0] = RESUME_VERSION_DEVICE;
        let mut bad_device = raw(&t);
        *bad_device.last_mut().unwrap() = b'.';
        for payload in [v1_tail, v2_bare, bad_device] {
            assert_eq!(
                r.auth.verify_resume(&resign(&payload), NOW),
                Err(Reject::ResumeMalformed)
            );
        }
    }

    #[test]
    fn resume_rejects_tampering_and_wrong_keys() {
        let r = rig();
        let t = r
            .auth
            .issue_resume(&session(9, "bob", NOW), NOW)
            .unwrap()
            .token;
        // Flip every hex digit in turn: never accepted.
        for i in RESUME_PREFIX.len()..t.len() {
            let mut bytes = t.clone().into_bytes();
            bytes[i] = if bytes[i] == b'0' { b'1' } else { b'0' };
            let tampered = String::from_utf8(bytes).unwrap();
            assert!(r.auth.verify_resume(&tampered, NOW).is_err(), "digit {i}");
        }
        // Another key never verifies.
        let other = Auth::new(
            Keyring::new(),
            ResumeKeys::new(vec![8; 32], None).unwrap(),
            BOOT,
            &cfg(),
        );
        assert_eq!(other.verify_resume(&t, NOW), Err(Reject::ResumeMac));
        for bad in [
            "",
            "r1.",
            "r1.zz",
            "r2.00",
            "r1.abc",
            &format!("r1.{}", "0".repeat(500)),
        ] {
            assert!(
                matches!(
                    r.auth.verify_resume(bad, NOW),
                    Err(Reject::ResumeMalformed | Reject::ResumeMac)
                ),
                "{bad:?}"
            );
        }
        let upper = t.to_ascii_uppercase().replacen("R1.", "r1.", 1);
        assert_eq!(
            r.auth.verify_resume(&upper, NOW),
            Err(Reject::ResumeMalformed)
        );
    }

    #[test]
    fn resume_key_rotation_accepts_the_previous_key() {
        let r = rig();
        let t = r
            .auth
            .issue_resume(&session(9, "bob", NOW), NOW)
            .unwrap()
            .token;
        let rotated = Auth::new(
            Keyring::new(),
            ResumeKeys::new(vec![9; 32], Some(vec![7; 32])).unwrap(),
            BOOT,
            &cfg(),
        );
        assert!(
            rotated.verify_resume(&t, NOW).is_ok(),
            "old key still verifies"
        );
        let fresh = rotated
            .issue_resume(&session(9, "bob", NOW), NOW)
            .unwrap()
            .token;
        assert!(
            r.auth.verify_resume(&fresh, NOW).is_err(),
            "new key is not the old one"
        );
        assert!(rotated.verify_resume(&fresh, NOW).is_ok());
        assert!(ResumeKeys::new(vec![1; 31], None).is_err());
        assert!(ResumeKeys::new(vec![1; 32], Some(vec![1; 8])).is_err());
    }

    #[test]
    fn secrets_do_not_appear_in_debug_output() {
        let r = rig();
        let resume = r.auth.issue_resume(&session(9, "bob", NOW), NOW).unwrap();
        let shown = format!("{resume:?}{:?}{:?}", r.signer, r.auth.resume.load());
        assert!(!shown.contains(&resume.token));
        assert!(!shown.contains("r1."));
        assert!(shown.contains("***"));
    }

    #[test]
    fn keyring_rules() {
        let mut ring = Keyring::new();
        assert!(ring.insert("", &[0; 32]).is_err());
        assert!(ring.insert("has space", &[0; 32]).is_err());
        assert!(ring.insert(&"k".repeat(65), &[0; 32]).is_err());
        assert!(ring.insert("k", &[0; 31]).is_err());
        ring.insert("k", &[0; 32]).unwrap();
        assert!(ring.insert("k", &[1; 32]).is_err(), "duplicate kid");
        let entries = [KeyEntry {
            kid: "p1".into(),
            public_key: "AB".repeat(32),
        }];
        assert_eq!(Keyring::from_entries(&entries).unwrap().len(), 1);
        assert!(Keyring::from_entries(&[]).is_err());
        let bad = [KeyEntry {
            kid: "p1".into(),
            public_key: "zz".repeat(32),
        }];
        assert!(Keyring::from_entries(&bad).is_err());
    }

    #[test]
    fn reload_swaps_keys_and_failure_changes_nothing() {
        let dir = std::env::temp_dir().join(format!("arena-auth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key_file = dir.join("resume.key");
        std::fs::write(&key_file, format!("{}\n", "11".repeat(32))).unwrap();
        let (signer, public) = TicketSigner::generate("p1").unwrap();
        let mut c = cfg();
        c.resume_key_file = key_file.clone();
        c.keys = vec![KeyEntry {
            kid: "p1".into(),
            public_key: hex_encode(&public),
        }];
        let auth = Auth::from_config(&c, BOOT).unwrap();
        assert!(
            auth.verify_ticket(&signer.sign(&TicketSpec::new(1, "a", NOW)), NOW)
                .is_ok()
        );
        let token = auth.issue_resume(&session(1, "a", NOW), NOW).unwrap().token;

        std::fs::write(&key_file, "22".repeat(32)).unwrap();
        auth.reload(&c).unwrap();
        assert_eq!(auth.verify_resume(&token, NOW), Err(Reject::ResumeMac));

        std::fs::write(&key_file, "short").unwrap();
        assert!(auth.reload(&c).is_err());
        let after = auth.issue_resume(&session(1, "a", NOW), NOW).unwrap().token;
        assert!(
            auth.verify_resume(&after, NOW).is_ok(),
            "failed reload keeps the old key"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_revoked_user_is_refused_by_ticket_and_by_resume_until_the_time_passes() {
        let r = rig();
        let ticket = |user: u64, at: u64| {
            r.auth
                .verify_ticket(&r.signer.sign(&TicketSpec::new(user, "x", at)), at)
        };
        let token = r
            .auth
            .issue_resume(&session(5, "x", NOW), NOW)
            .unwrap()
            .token;
        assert!(r.auth.verify_resume(&token, NOW).is_ok());

        r.auth.revocations().revoke(5, NOW + 60_000, NOW).unwrap();
        assert_eq!(ticket(5, NOW), Err(Reject::Revoked));
        assert_eq!(r.auth.verify_resume(&token, NOW), Err(Reject::Revoked));
        assert!(ticket(6, NOW).is_ok(), "other users are not affected");
        // A refused ticket is not recorded as used: the deny list answers before the replay set.
        assert_eq!(r.auth.replay().len(), 1);

        // The ban ends by itself.
        assert!(ticket(5, NOW + 60_001).is_ok());
        // Clearing lifts it at once.
        r.auth.revocations().revoke(5, u64::MAX, NOW).unwrap();
        assert_eq!(r.auth.verify_resume(&token, NOW), Err(Reject::Revoked));
        assert!(r.auth.revocations().clear(5));
        assert!(!r.auth.revocations().clear(5));
        assert!(r.auth.verify_resume(&token, NOW).is_ok());
    }

    #[test]
    fn the_deny_list_is_bounded_and_prunes() {
        let list = Revocations::new(3);
        for user in 1..=3 {
            list.revoke(user, NOW + user * 1_000, NOW).unwrap();
        }
        assert_eq!(list.len(), 3);
        // Full of live entries: a new user is refused, an existing one can be extended.
        assert_eq!(list.revoke(4, NOW + 9_000, NOW), Err(RevocationsFull));
        list.revoke(2, NOW + 8_000, NOW).unwrap();
        assert_eq!(list.len(), 3);
        // Once an entry ended there is room again (the full list prunes before it refuses).
        list.revoke(4, NOW + 9_000, NOW + 1_500).unwrap();
        assert_eq!(list.len(), 3);
        assert!(!list.is_revoked(1, NOW + 1_500));
        assert!(list.is_revoked(4, NOW + 1_500));
        // Housekeeping drops the rest; an `until` that is not in the future clears the user.
        list.prune(NOW + 8_500);
        assert_eq!(list.len(), 1);
        list.revoke(4, NOW, NOW).unwrap();
        assert!(list.is_empty());
        assert!(!list.is_revoked(4, 0));
    }

    #[test]
    fn user_ids_stop_at_two_to_the_53_minus_1() {
        assert_eq!(parse_user_id("9007199254740991"), Some(MAX_USER_ID));
        assert_eq!(parse_user_id("9007199254740992"), None);
        assert_eq!(parse_user_id("0"), None);
        assert_eq!(parse_user_id("1"), Some(1));
        // A resume token minted for an id above the cap (a bug elsewhere, or a leaked key) is
        // refused as well.
        let r = rig();
        let token = r
            .auth
            .issue_resume(&session(MAX_USER_ID + 1, "x", NOW), NOW)
            .unwrap()
            .token;
        assert_eq!(
            r.auth.verify_resume(&token, NOW),
            Err(Reject::ResumeMalformed)
        );
    }

    #[test]
    fn prepare_validates_without_installing() {
        let dir = std::env::temp_dir().join(format!("arena-auth-prep-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key_file = dir.join("resume.key");
        std::fs::write(&key_file, "11".repeat(32)).unwrap();
        let (signer, public) = TicketSigner::generate("p1").unwrap();
        let mut c = cfg();
        c.resume_key_file = key_file.clone();
        c.keys = vec![KeyEntry {
            kid: "p1".into(),
            public_key: hex_encode(&public),
        }];
        let auth = Auth::from_config(&c, BOOT).unwrap();
        let token = auth.issue_resume(&session(1, "a", NOW), NOW).unwrap().token;
        std::fs::write(&key_file, "22".repeat(32)).unwrap();
        let prepared = Auth::prepare(&c).unwrap();
        assert!(
            auth.verify_resume(&token, NOW).is_ok(),
            "preparing changes nothing"
        );
        auth.install(prepared);
        assert_eq!(auth.verify_resume(&token, NOW), Err(Reject::ResumeMac));
        assert!(
            auth.verify_ticket(&signer.sign(&TicketSpec::new(1, "a", NOW)), NOW)
                .is_ok()
        );
        std::fs::write(&key_file, "short").unwrap();
        assert!(Auth::prepare(&c).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn name_sanitiser() {
        for ok in [
            "a",
            "Magnus",
            "Nguyễn Văn A",
            "ngô_bảo-châu.2",
            "李小龍",
            "Ünal",
            "x".repeat(20).as_str(),
        ] {
            assert!(sanitise_name(ok).is_ok(), "{ok:?}");
        }
        let cases: [(&str, NameError); 15] = [
            ("", NameError::Empty),
            (&"x".repeat(21), NameError::TooLong),
            (" a", NameError::BadSpacing),
            ("a ", NameError::BadSpacing),
            ("a  b", NameError::BadSpacing),
            ("a\nb", NameError::BadChar),
            ("a\u{0}b", NameError::BadChar),
            ("a\u{7f}", NameError::BadChar),
            ("a\u{202E}b", NameError::BadChar),
            ("a\u{2066}b", NameError::BadChar),
            ("a\u{200B}b", NameError::BadChar),
            ("a\u{FEFF}", NameError::BadChar),
            ("\u{3164}", NameError::BadChar),
            ("a\u{0301}", NameError::BadChar),
            ("<b>", NameError::BadChar),
        ];
        for (name, why) in cases {
            assert_eq!(sanitise_name(name).unwrap_err(), why, "{name:?}");
        }
        assert_eq!(
            sanitise_name(&"é".repeat(21)).unwrap_err(),
            NameError::TooLong,
            "counted in characters, not bytes"
        );
        assert!(sanitise_name(&"é".repeat(20)).is_ok());
    }

    #[test]
    fn rfc3339_parsing_is_strict() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:01.5Z"), Some(1_500));
        assert_eq!(
            parse_rfc3339_ms("2026-12-02T10:00:00.123456789Z"),
            Some(1_796_205_600_123)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-02T17:00:00+07:00"),
            parse_rfc3339_ms("2026-12-02T10:00:00Z")
        );
        assert_eq!(
            parse_rfc3339_ms("2026-12-02T05:00:00-05:00"),
            parse_rfc3339_ms("2026-12-02T10:00:00Z")
        );
        assert_eq!(
            parse_rfc3339_ms("2024-02-29T00:00:00Z"),
            Some(1_709_164_800_000)
        );
        for bad in [
            "",
            "2026-12-02",
            "2026-12-02 10:00:00Z",
            "2026-12-02T10:00:00",
            "2026-12-02T10:00:00z",
            "2026-12-02T10:00:00.Z",
            "2026-12-02T10:00:00.1234567890Z",
            "2026-13-02T10:00:00Z",
            "2026-02-29T10:00:00Z",
            "2026-12-02T24:00:00Z",
            "2026-12-02T10:60:00Z",
            "2026-12-02T10:00:60Z",
            "2026-12-02T10:00:00+0700",
            "2026-12-02T10:00:00+24:00",
            "2026-12-02T10:00:00Z ",
            "1969-12-31T23:59:59Z",
            "2026-12-02T00:00:00+01:00x",
            "٢٠٢٦-12-02T10:00:00Z",
        ] {
            assert_eq!(parse_rfc3339_ms(bad), None, "{bad:?}");
        }
        // Before the epoch once the offset is applied.
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00+01:00"), None);
    }

    proptest! {
        #[test]
        fn rfc3339_round_trips(ms in 0u64..253_402_300_799_000) {
            prop_assert_eq!(parse_rfc3339_ms(&format_rfc3339_ms(ms)), Some(ms));
        }

        /// Any text is a frame the verifier answers without panicking.
        #[test]
        fn verifiers_never_panic(text in "\\PC{0,400}", tail in "[A-Za-z0-9_.-]{0,300}") {
            let r = rig();
            let _ = r.auth.verify_ticket(&text, NOW);
            let _ = r.auth.verify_ticket(&format!("v4.public.{tail}"), NOW);
            let _ = r.auth.verify_ticket(&format!("v4.public.{tail}.{tail}"), NOW);
            let _ = r.auth.verify_resume(&text, NOW);
            let _ = r.auth.verify_resume(&format!("r1.{tail}"), NOW);
            let _ = sanitise_name(&text);
            let _ = parse_rfc3339_ms(&text);
        }

        #[test]
        fn names_are_accepted_only_when_clean(text in "\\PC{0,30}") {
            if let Ok(name) = sanitise_name(&text) {
                prop_assert!(name.chars().count() <= MAX_NAME_CHARS);
                prop_assert!(!name.chars().any(|c| c.is_control()));
                prop_assert_eq!(name.trim(), &*name);
            }
        }
    }
}
