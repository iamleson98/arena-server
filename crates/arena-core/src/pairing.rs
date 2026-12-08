//! Pure lobby pairing for one pool (one time control and rated flag).
//!
//! Rules:
//! - Acceptance window of a seek: `+-50` rating points widening linearly to `+-500` over
//!   30 s of waiting ([`window`]). A pair is allowed when the rating gap fits the **wider** of
//!   the two windows: a long waiter's widened window helps it find a partner, and the fresh
//!   seeker accepts (it asked to be paired with whoever is close enough for the one who
//!   has waited). Seeks are served longest-waiting first, so the seek being served always owns
//!   the wider window and the outward walk is bounded by it.
//! - Never pair a user with themselves, or with their `last_opponent` (either direction);
//!   that block expires once either player has waited [`REMATCH_AFTER_CS`] (60 s), so a
//!   small pool cannot starve.
//! - Rated games never pair two seeks sharing a non-zero `ip_hash` or `device_hash`
//!   (0 means unknown). [`pair_counting`] counts the candidates these two rules refused.
//! - Two seeks that both hard-request the same colour (white/white or black/black) never pair.
//! - Seeks are deduplicated by user inside [`pair`] (the longest wait is kept). The lobby must
//!   still remove a paired user from **all** pools it keeps them in (other time controls,
//!   rated and casual), because this function sees one pool only.
//! - Greedy: seeks are served longest-waiting first (then lower user id); each takes the
//!   nearest-rated acceptable partner (ties: longer wait, lower user id). Candidates are
//!   found by walking outward in a rating-sorted linked list of unmatched seeks, bounded by
//!   the seek's own window and by [`MAX_PROBES`] candidates, so the whole wave is
//!   `O(n log n + n * MAX_PROBES)`. Lila's PoolMatching builds a graph; greedy is accepted
//!   for v1.
//! - Colours: an explicit preference beats a balance hint (the opposite of the colour last
//!   played), which beats nothing; on a tie the longer waiter, then the lower user id, gets
//!   white.
//! - Deterministic: the result depends only on the set of seeks, not on input order (two
//!   seeks of one user with equal wait are resolved by input order).

use std::cmp::Ordering;

/// Rating points of the window at zero wait.
pub const WINDOW_MIN: u32 = 50;
/// Rating points of the window after [`WINDOW_FULL_CS`].
pub const WINDOW_MAX: u32 = 500;
/// Wait after which the window is at its widest: 30 s in centiseconds.
pub const WINDOW_FULL_CS: u64 = 3_000;
/// Wait after which the last-opponent block lapses: 60 s in centiseconds.
pub const REMATCH_AFTER_CS: u64 = 6_000;
/// Most candidates inspected per seek.
pub const MAX_PROBES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Color {
    White,
    Black,
}

impl Color {
    pub fn opposite(self) -> Self {
        match self {
            Color::White => Color::Black,
            Color::Black => Color::White,
        }
    }
}

/// A seeker's requested colour.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColorPref {
    Random,
    White,
    Black,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Seek {
    pub user: u64,
    pub rating: i16,
    /// Carried from the rating row for the caller; matching does not depend on it.
    pub provisional: bool,
    pub waited_cs: u64,
    pub color_pref: ColorPref,
    /// Colour the user played last, for balancing.
    pub last_color: Option<Color>,
    /// Hash of the IPv4 address or the IPv6 /64; 0 when unknown.
    pub ip_hash: u64,
    /// Hash of the device id; 0 when unknown.
    pub device_hash: u64,
    pub last_opponent: Option<u64>,
    pub rated: bool,
}

/// Half-width of the acceptable rating gap after `waited_cs` centiseconds.
pub fn window(waited_cs: u64) -> u32 {
    let w = waited_cs.min(WINDOW_FULL_CS) as u32;
    WINDOW_MIN + (WINDOW_MAX - WINDOW_MIN) * w / WINDOW_FULL_CS as u32
}

/// Candidate pairs of a wave that every other rule allowed and the rated same-network rules
/// refused: one network (`ip_hash`) or, on different networks, one device (`device_hash`). Two
/// seeks that keep waiting are counted again in every wave.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Skipped {
    pub network: u64,
    pub device: u64,
}

/// Why two seeks may not pair.
enum Block {
    Rules,
    Network,
    Device,
}

fn compatible(a: &Seek, b: &Seek) -> Result<(), Block> {
    if a.user == b.user || a.rated != b.rated {
        return Err(Block::Rules);
    }
    let rematch_ok = a.waited_cs >= REMATCH_AFTER_CS || b.waited_cs >= REMATCH_AFTER_CS;
    if !rematch_ok && (a.last_opponent == Some(b.user) || b.last_opponent == Some(a.user)) {
        return Err(Block::Rules);
    }
    if a.color_pref != ColorPref::Random && a.color_pref == b.color_pref {
        return Err(Block::Rules);
    }
    if a.rated && a.ip_hash != 0 && a.ip_hash == b.ip_hash {
        return Err(Block::Network);
    }
    if a.rated && a.device_hash != 0 && a.device_hash == b.device_hash {
        return Err(Block::Device);
    }
    Ok(())
}

/// Order in which seeks are served: longest wait first, then user id.
fn priority(a: &Seek, b: &Seek) -> Ordering {
    b.waited_cs.cmp(&a.waited_cs).then(a.user.cmp(&b.user))
}

/// Colour wish with strength: explicit 2, balance hint 1, none 0.
fn wish(s: &Seek) -> (Option<Color>, i32) {
    match s.color_pref {
        ColorPref::White => (Some(Color::White), 2),
        ColorPref::Black => (Some(Color::Black), 2),
        ColorPref::Random => match s.last_color {
            Some(c) => (Some(c.opposite()), 1),
            None => (None, 0),
        },
    }
}

fn white_score(s: &Seek) -> i32 {
    match wish(s) {
        (Some(Color::White), n) => n,
        (Some(Color::Black), n) => -n,
        (None, _) => 0,
    }
}

/// Returns `(white, black)` for two paired seeks.
fn assign(a: &Seek, b: &Seek) -> (u64, u64) {
    let diff = white_score(a) - white_score(b);
    let a_white = match diff.cmp(&0) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => priority(a, b) != Ordering::Greater,
    };
    if a_white {
        (a.user, b.user)
    } else {
        (b.user, a.user)
    }
}

/// Keeps one seek per user: the longest wait (then lower rating).
fn dedupe(seeks: &[Seek]) -> Vec<Seek> {
    let mut all = seeks.to_vec();
    all.sort_by(|a, b| {
        a.user
            .cmp(&b.user)
            .then(b.waited_cs.cmp(&a.waited_cs))
            .then(a.rating.cmp(&b.rating))
    });
    all.dedup_by_key(|s| s.user);
    all
}

/// Pairs one pool's seeks. Each user appears in at most one pair; unpaired seeks wait.
pub fn pair(seeks: &[Seek]) -> Vec<(u64, u64)> {
    pair_counting(seeks, &mut Skipped::default())
}

/// [`pair`], adding to `skipped` the candidates the rated same-network rules refused.
pub fn pair_counting(seeks: &[Seek], skipped: &mut Skipped) -> Vec<(u64, u64)> {
    let seeks = &dedupe(seeks)[..];
    let n = seeks.len();
    // Rating-sorted order, ties by wait then user so the list is input-order independent.
    let mut by_rating: Vec<usize> = (0..n).collect();
    by_rating.sort_unstable_by(|&i, &j| {
        seeks[i]
            .rating
            .cmp(&seeks[j].rating)
            .then_with(|| priority(&seeks[i], &seeks[j]))
    });
    let mut pos = vec![0usize; n];
    for (p, &i) in by_rating.iter().enumerate() {
        pos[i] = p;
    }
    // Doubly linked list over rating positions; `n` is the null link.
    let mut prev: Vec<usize> = (0..n).map(|p| p.wrapping_sub(1)).collect();
    let mut next: Vec<usize> = (1..=n).collect();
    if n > 0 {
        prev[0] = n;
    }
    let unlink = |p: usize, prev: &mut Vec<usize>, next: &mut Vec<usize>| {
        let (a, b) = (prev[p], next[p]);
        if a != n {
            next[a] = b;
        }
        if b != n {
            prev[b] = a;
        }
    };

    let mut order: Vec<usize> = (0..n).collect();
    order.sort_unstable_by(|&i, &j| priority(&seeks[i], &seeks[j]));
    let mut done = vec![false; n];
    let mut out = Vec::new();

    for &i in &order {
        if done[i] {
            continue;
        }
        let me = &seeks[i];
        let my_window = i32::try_from(window(me.waited_cs)).unwrap_or(i32::MAX);
        let mut left = prev[pos[i]];
        let mut right = next[pos[i]];
        let mut best: Option<usize> = None;
        let mut probes = 0;
        while probes < MAX_PROBES {
            let l_gap = (left != n)
                .then(|| i32::from(me.rating) - i32::from(seeks[by_rating[left]].rating));
            let r_gap = (right != n)
                .then(|| i32::from(seeks[by_rating[right]].rating) - i32::from(me.rating));
            let take_left = match (l_gap, r_gap) {
                (None, None) => break,
                (Some(_), None) => true,
                (None, Some(_)) => false,
                (Some(l), Some(r)) => match l.cmp(&r) {
                    Ordering::Less => true,
                    Ordering::Greater => false,
                    Ordering::Equal => {
                        priority(&seeks[by_rating[left]], &seeks[by_rating[right]])
                            != Ordering::Greater
                    }
                },
            };
            let (cand_pos, gap) = if take_left {
                (left, l_gap.unwrap_or(i32::MAX))
            } else {
                (right, r_gap.unwrap_or(i32::MAX))
            };
            if gap > my_window {
                break;
            }
            probes += 1;
            let j = by_rating[cand_pos];
            let other = &seeks[j];
            if take_left {
                left = prev[cand_pos];
            } else {
                right = next[cand_pos];
            }
            match compatible(me, other) {
                Ok(()) => {
                    best = Some(j);
                    break;
                }
                Err(Block::Network) => skipped.network += 1,
                Err(Block::Device) => skipped.device += 1,
                Err(Block::Rules) => {}
            }
        }
        if let Some(j) = best {
            done[i] = true;
            done[j] = true;
            unlink(pos[i], &mut prev, &mut next);
            unlink(pos[j], &mut prev, &mut next);
            out.push(assign(me, &seeks[j]));
        }
    }
    out
}
