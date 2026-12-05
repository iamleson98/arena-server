//! Time-ordered 47-bit game ids: `(secs_since_2026_01_01 << 17) | feistel17(counter)`,
//! rendered as exactly 8 base62 characters (digits, upper case, lower case: ASCII order, so
//! string order equals numeric order). No clock reads: callers pass the time in.

use thiserror::Error;

/// Unix seconds of 2026-01-01T00:00:00Z.
pub const EPOCH_2026_UNIX_SECS: u64 = 1_767_225_600;
/// Bits of the permuted counter.
pub const COUNTER_BITS: u32 = 17;
/// Counter values per second.
pub const COUNTER_SPACE: u32 = 1 << COUNTER_BITS;
/// Bits of a game id.
pub const ID_BITS: u32 = 47;
/// Largest valid id.
pub const MAX_ID: u64 = (1 << ID_BITS) - 1;
/// Characters of the text form.
pub const ID_LEN: usize = 8;

const ALPHABET: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const LEFT_BITS: u32 = 8;
const RIGHT_BITS: u32 = 9;
const LEFT_MASK: u32 = (1 << LEFT_BITS) - 1;
const RIGHT_MASK: u32 = (1 << RIGHT_BITS) - 1;
const ROUNDS: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum IdError {
    #[error("game id text must be exactly {ID_LEN} base62 characters")]
    BadLength,
    #[error("invalid base62 character")]
    BadChar,
    #[error("game id exceeds 47 bits")]
    Overflow,
    #[error("time is before 2026-01-01 or beyond the id range")]
    TimeOutOfRange,
}

fn round_fn(half: u32, key: u32, round: u32) -> u32 {
    let mut x = u64::from(half) ^ (u64::from(key) << 8) ^ (u64::from(round) << 40);
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    (x ^ (x >> 31)) as u32
}

/// Keyed 4-round unbalanced Feistel permutation of the 17-bit values (8-bit left, 9-bit
/// right half). Bijective for every key; `x` is masked to 17 bits.
pub fn feistel17(key: u32, x: u32) -> u32 {
    let x = x & (COUNTER_SPACE - 1);
    let (mut l, mut r) = (x >> RIGHT_BITS, x & RIGHT_MASK);
    for round in 0..ROUNDS {
        if round % 2 == 0 {
            r ^= round_fn(l, key, round) & RIGHT_MASK;
        } else {
            l ^= round_fn(r, key, round) & LEFT_MASK;
        }
    }
    (l << RIGHT_BITS) | r
}

/// Inverse of [`feistel17`].
pub fn feistel17_inv(key: u32, y: u32) -> u32 {
    let y = y & (COUNTER_SPACE - 1);
    let (mut l, mut r) = (y >> RIGHT_BITS, y & RIGHT_MASK);
    for round in (0..ROUNDS).rev() {
        if round % 2 == 0 {
            r ^= round_fn(l, key, round) & RIGHT_MASK;
        } else {
            l ^= round_fn(r, key, round) & LEFT_MASK;
        }
    }
    (l << RIGHT_BITS) | r
}

/// A 47-bit game id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GameId(u64);

impl GameId {
    /// `None` when `raw` needs more than 47 bits.
    pub fn new(raw: u64) -> Option<Self> {
        (raw <= MAX_ID).then_some(Self(raw))
    }

    pub fn get(self) -> u64 {
        self.0
    }

    /// Seconds since 2026-01-01 encoded in the id.
    pub fn secs(self) -> u64 {
        self.0 >> COUNTER_BITS
    }

    /// The 8-character base62 form.
    pub fn encode(self) -> [u8; ID_LEN] {
        let mut out = [b'0'; ID_LEN];
        let mut v = self.0;
        for slot in out.iter_mut().rev() {
            *slot = ALPHABET[(v % 62) as usize];
            v /= 62;
        }
        out
    }

    /// The 8-character base62 form as a string.
    pub fn to_base62(self) -> String {
        self.encode().iter().map(|&b| char::from(b)).collect()
    }

    /// Parses exactly 8 base62 characters; rejects other lengths, characters and values
    /// above 47 bits.
    pub fn decode(text: &[u8]) -> Result<Self, IdError> {
        if text.len() != ID_LEN {
            return Err(IdError::BadLength);
        }
        let mut v: u64 = 0;
        for &c in text {
            let d = match c {
                b'0'..=b'9' => c - b'0',
                b'A'..=b'Z' => c - b'A' + 10,
                b'a'..=b'z' => c - b'a' + 36,
                _ => return Err(IdError::BadChar),
            };
            v = v * 62 + u64::from(d);
        }
        Self::new(v).ok_or(IdError::Overflow)
    }

    pub fn parse(text: &str) -> Result<Self, IdError> {
        Self::decode(text.as_bytes())
    }
}

/// Generator state: ids are unique and non-decreasing in their seconds field. Within one
/// second the permuted counter gives an unpredictable order. When a second's 131072
/// counters are used up, ids continue in the next second; if time then lags behind, the
/// generator keeps issuing from its own (later) second, so ordering never regresses.
#[derive(Debug, Clone)]
pub struct GameIdGen {
    key: u32,
    secs: u64,
    counter: u32,
}

impl GameIdGen {
    pub fn new(key: u32) -> Self {
        Self {
            key,
            secs: 0,
            counter: 0,
        }
    }

    /// Resumes after a restart. `max_existing_id` must be the maximum id over **both** the
    /// `game` table and the `Create` ids still in the journal tables (the newest id can only be
    /// found by the maximum: ids are not issued in numeric order inside one second, because the
    /// counter is permuted). Every id of that second may already be taken, so the generator
    /// continues from the next second with a fresh counter; it never depends on the key.
    pub fn resume(key: u32, max_existing_id: GameId) -> Self {
        Self {
            key,
            secs: max_existing_id.secs() + 1,
            counter: 0,
        }
    }

    fn advance_counter(&mut self) {
        self.counter += 1;
        if self.counter == COUNTER_SPACE {
            self.counter = 0;
            self.secs += 1;
        }
    }

    /// Issues the next id. `now_unix_secs` is the caller's wall-clock time in Unix seconds.
    pub fn next(&mut self, now_unix_secs: u64) -> Result<GameId, IdError> {
        let now = now_unix_secs
            .checked_sub(EPOCH_2026_UNIX_SECS)
            .ok_or(IdError::TimeOutOfRange)?;
        if now > self.secs {
            self.secs = now;
            self.counter = 0;
        }
        let raw = (self.secs << COUNTER_BITS) | u64::from(feistel17(self.key, self.counter));
        let id = GameId::new(raw).ok_or(IdError::TimeOutOfRange)?;
        self.advance_counter();
        Ok(id)
    }
}
