//! A client of the portal REST API and the admin listener (`docs/PROTOCOL.md` section 6).

use std::net::SocketAddr;
use std::time::Duration;

use serde::de::DeserializeOwned;

use crate::archive::{Archived, FeedItem, Live, Metrics, RatingRow, RawFeed, RawGame};
use crate::net::http;

#[derive(Clone)]
pub struct Api {
    pub admin: SocketAddr,
    pub key: String,
}

/// Rate limited (429) and busy (503) answers are retried this many times.
const RETRIES: u32 = 40;

impl Api {
    pub fn new(admin: SocketAddr, key: &str) -> Self {
        Self {
            admin,
            key: key.to_owned(),
        }
    }

    /// GET with the bearer key; 429 and 503 wait and retry.
    async fn get(&self, path: &str) -> Result<(u16, String), String> {
        for attempt in 0..RETRIES {
            let (status, body) = http(self.admin, "GET", path, Some(&self.key)).await?;
            if status != 429 && status != 503 {
                return Ok((status, body));
            }
            tokio::time::sleep(Duration::from_millis(50 * u64::from(attempt + 1).min(20))).await;
        }
        Err(format!("{path}: still busy after {RETRIES} tries"))
    }

    async fn json<T: DeserializeOwned>(&self, path: &str) -> Result<Option<T>, String> {
        let (status, body) = self.get(path).await?;
        match status {
            200 => serde_json::from_str(&body).map(Some).map_err(|e| {
                format!(
                    "{path}: {e}: {}",
                    body.chars().take(200).collect::<String>()
                )
            }),
            404 => Ok(None),
            other => Err(format!(
                "{path}: HTTP {other}: {}",
                body.chars().take(200).collect::<String>()
            )),
        }
    }

    /// The archived game; `None` while it is not committed (404).
    pub async fn game(&self, id: &str) -> Result<Option<Archived>, String> {
        match self.json::<RawGame>(&format!("/api/v1/games/{id}")).await? {
            Some(raw) => raw.into_archived().map(Some),
            None => Ok(None),
        }
    }

    /// The whole feed in commit order.
    pub async fn feed(&self) -> Result<Vec<FeedItem>, String> {
        self.feed_after(0).await
    }

    /// The `seq` of the newest archived game (0 for an empty archive).
    pub async fn feed_head(&self) -> Result<u64, String> {
        Ok(self.feed().await?.last().map_or(0, |item| item.seq))
    }

    /// The feed after `seq` in commit order.
    pub async fn feed_after(&self, seq: u64) -> Result<Vec<FeedItem>, String> {
        let mut items = Vec::new();
        let mut after = seq;
        loop {
            let page: RawFeed = self
                .json(&format!("/api/v1/feed?after_seq={after}&limit=200"))
                .await?
                .ok_or("the feed answered 404")?;
            if page.games.is_empty() {
                return Ok(items);
            }
            items.extend(
                page.games
                    .into_iter()
                    .map(|g| {
                        let game = g.into_archived();
                        game.map(|g| FeedItem {
                            id: g.id,
                            seq: g.seq,
                        })
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            );
            if page.next_seq <= after {
                return Err(format!("the feed did not advance past seq {after}"));
            }
            after = page.next_seq;
        }
    }

    pub async fn rating(&self, user: u64, perf: u8) -> Result<Option<RatingRow>, String> {
        self.json(&format!("/api/v1/users/{user}/rating/{perf}"))
            .await
    }

    pub async fn live(&self) -> Result<Live, String> {
        self.json("/api/v1/live")
            .await?
            .ok_or_else(|| "/api/v1/live answered 404".to_owned())
    }

    pub async fn metrics(&self) -> Result<Metrics, String> {
        let (status, body) = http(self.admin, "GET", "/metrics", None).await?;
        if status == 200 {
            Ok(Metrics::parse(&body))
        } else {
            Err(format!("/metrics: HTTP {status}"))
        }
    }

    pub async fn ready(&self) -> bool {
        matches!(http(self.admin, "GET", "/readyz", None).await, Ok((200, _)))
    }
}
