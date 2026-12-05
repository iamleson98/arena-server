//! What the server says after the fact: the REST API's JSON (`docs/PROTOCOL.md` section 6) as
//! typed values, and the `/metrics` text as a flat map.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Rating before a game, the RD used and the delta, as the archive stores them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chg {
    pub before: i16,
    pub rd: u16,
    pub delta: i16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RatingState {
    Applied { w: Chg, b: Chg },
    Unrated,
    Failed,
}

#[derive(Debug, Deserialize)]
struct RawRating {
    state: String,
    w: Option<Chg>,
    b: Option<Chg>,
}

/// `GET /api/v1/games/{id}` and the summaries of the feed (no moves, no clocks).
#[derive(Debug, Deserialize)]
pub struct RawGame {
    id: String,
    w: String,
    b: String,
    init: u32,
    inc: u32,
    rated: bool,
    perf: u8,
    end_ms: u64,
    st: String,
    res: String,
    plies: u32,
    seq: u64,
    rating: RawRating,
    #[serde(default)]
    moves: Option<String>,
    #[serde(default)]
    clk: Option<Vec<u32>>,
}

/// An archived game with its moves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Archived {
    pub id: String,
    pub w: u64,
    pub b: u64,
    pub init_cs: u32,
    pub inc_cs: u32,
    pub rated: bool,
    pub perf: u8,
    pub end_ms: u64,
    pub st: String,
    pub res: String,
    pub plies: u32,
    pub seq: u64,
    pub rating: RatingState,
    pub moves: Vec<String>,
    pub clk: Vec<u32>,
}

impl RawGame {
    pub fn into_archived(self) -> Result<Archived, String> {
        let rating = match (self.rating.state.as_str(), self.rating.w, self.rating.b) {
            ("applied", Some(w), Some(b)) => RatingState::Applied { w, b },
            ("unrated", _, _) => RatingState::Unrated,
            ("failed", _, _) => RatingState::Failed,
            (state, _, _) => return Err(format!("unreadable rating state {state:?}")),
        };
        Ok(Archived {
            w: self
                .w
                .parse()
                .map_err(|_| format!("bad user id {:?}", self.w))?,
            b: self
                .b
                .parse()
                .map_err(|_| format!("bad user id {:?}", self.b))?,
            id: self.id,
            init_cs: self.init,
            inc_cs: self.inc,
            rated: self.rated,
            perf: self.perf,
            end_ms: self.end_ms,
            st: self.st,
            res: self.res,
            plies: self.plies,
            seq: self.seq,
            rating,
            moves: self
                .moves
                .unwrap_or_default()
                .split_whitespace()
                .map(str::to_owned)
                .collect(),
            clk: self.clk.unwrap_or_default(),
        })
    }
}

/// One entry of `GET /api/v1/feed`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FeedItem {
    pub id: String,
    pub seq: u64,
}

#[derive(Debug, Deserialize)]
pub struct RawFeed {
    pub games: Vec<RawGame>,
    pub next_seq: u64,
}

/// `GET /api/v1/users/{user}/rating/{perf}`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RatingRow {
    pub rating: i16,
    pub rd: u16,
    pub games: u32,
}

/// `GET /api/v1/live`.
#[derive(Debug, Deserialize)]
pub struct Live {
    pub games: u64,
    #[serde(default)]
    pub sockets: u64,
    #[serde(default)]
    pub shedding: bool,
}

/// The Prometheus text as `name` or `name{label="value"}` to value.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Metrics(pub BTreeMap<String, f64>);

impl Metrics {
    pub fn parse(text: &str) -> Self {
        let mut map = BTreeMap::new();
        for line in text.lines().filter(|l| !l.starts_with('#')) {
            if let Some((key, value)) = line.rsplit_once(' ')
                && let Ok(value) = value.parse::<f64>()
            {
                map.insert(key.to_owned(), value);
            }
        }
        Self(map)
    }

    /// The series called exactly `key`.
    pub fn get(&self, key: &str) -> Option<f64> {
        self.0.get(key).copied()
    }

    /// The sum of every series of the metric `name` (all label values); `None` when absent.
    pub fn sum(&self, name: &str) -> Option<f64> {
        let labelled = format!("{name}{{");
        let mut found = false;
        let mut total = 0.0;
        for (key, value) in &self.0 {
            if key == name || key.starts_with(&labelled) {
                found = true;
                total += value;
            }
        }
        found.then_some(total)
    }

    /// An upper-bound estimate of quantile `q` from a cumulative `_bucket` histogram.
    pub fn quantile(&self, name: &str, q: f64) -> Option<f64> {
        self.quantile_since(name, q, &Metrics::default())
    }

    /// [`Metrics::quantile`] of what was counted after `before` was taken: a server that was
    /// already running (and had counted earlier runs) is judged on this run alone.
    pub fn quantile_since(&self, name: &str, q: f64, before: &Metrics) -> Option<f64> {
        let mut buckets: Vec<(f64, f64)> = self
            .0
            .iter()
            .filter_map(|(key, value)| {
                let rest = key.strip_prefix(name)?.strip_prefix("_bucket{le=\"")?;
                let le = rest.strip_suffix("\"}")?;
                let bound = if le == "+Inf" {
                    f64::INFINITY
                } else {
                    le.parse().ok()?
                };
                Some((bound, (*value - before.get(key).unwrap_or(0.0)).max(0.0)))
            })
            .collect();
        buckets.sort_by(|a, b| a.0.total_cmp(&b.0));
        let total = buckets.last()?.1;
        if total <= 0.0 {
            return None;
        }
        buckets
            .iter()
            .find(|(_, cumulative)| *cumulative >= total * q)
            .map(|(bound, _)| *bound)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metrics_parse_sum_and_quantile() {
        let m = Metrics::parse(
            "# TYPE arena_x_total counter\narena_x_total{reason=\"a\"} 1\narena_x_total{reason=\"b\"} 2\n\
             arena_y 3\narena_h_bucket{le=\"1\"} 5\narena_h_bucket{le=\"10\"} 9\narena_h_bucket{le=\"+Inf\"} 10\n",
        );
        assert_eq!(m.sum("arena_x_total"), Some(3.0));
        assert_eq!(m.sum("arena_y"), Some(3.0));
        assert_eq!(m.sum("arena_missing"), None);
        assert_eq!(m.quantile("arena_h", 0.5), Some(1.0));
        assert_eq!(m.quantile("arena_h", 0.9), Some(10.0));
        assert_eq!(m.quantile("arena_h", 0.99), Some(f64::INFINITY));
    }

    #[test]
    fn a_quantile_since_a_snapshot_counts_only_what_came_after() {
        let before = Metrics::parse(
            "arena_h_bucket{le=\"1\"} 100\narena_h_bucket{le=\"10\"} 100\narena_h_bucket{le=\"+Inf\"} 100\n",
        );
        let after = Metrics::parse(
            "arena_h_bucket{le=\"1\"} 100\narena_h_bucket{le=\"10\"} 110\narena_h_bucket{le=\"+Inf\"} 110\n",
        );
        assert_eq!(after.quantile("arena_h", 0.5), Some(1.0));
        assert_eq!(after.quantile_since("arena_h", 0.5, &before), Some(10.0));
        assert_eq!(after.quantile_since("arena_h", 0.5, &after), None);
    }

    #[test]
    fn a_game_parses_with_its_rating() {
        let raw: RawGame = serde_json::from_str(
            r#"{"id":"0000000a","w":"1","b":"2","init":18000,"inc":0,"rated":true,"perf":3,"perf_name":"blitz","src":1,"start_ms":1,"end_ms":2,"st":"mate","res":"0-1","plies":4,"seq":1,"rating":{"state":"applied","w":{"before":1500,"rd":500,"delta":-90},"b":{"before":1500,"rd":500,"delta":90}},"moves":"f2f3 e7e5 g2g4 d8h4","clk":[1,2,3,4]}"#,
        )
        .unwrap();
        let game = raw.into_archived().unwrap();
        assert_eq!(
            (game.w, game.b, game.moves.len(), game.clk.len()),
            (1, 2, 4, 4)
        );
        assert!(matches!(game.rating, RatingState::Applied { w, .. } if w.delta == -90));
    }
}
