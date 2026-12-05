//! Journal rotation: flip the active table, later empty the old one.
//!
//! Protocol (the caller owns the snapshot pass in between):
//!
//! 1. [`Writer::begin_rotation`] flips the active table in `meta` (and sets `rotating`).
//! 2. The caller starts the snapshot pass; every live game is snapshotted into the new table.
//! 3. Once the writer committed the pass's last snapshot (`Shared::rotation_confirmed`),
//!    [`Writer::finish_rotation`] runs `DELETE FROM <old>` and clears `rotating` in ONE
//!    transaction.
//!
//! A crash anywhere in between is safe: recovery reads the inactive then the active table, and
//! the old table is only deleted after every live game has a newer snapshot. A pass that fails
//! is retried with another `begin_rotation`, which does **not** flip again while `rotating`
//! (the old table must not become the target while it still holds the only older records).

use std::time::{Duration, Instant};

use sqlx::Connection;

use crate::{
    error::StoreError,
    schema::{META_ACTIVE, META_ROTATING},
    writer::Writer,
};

const SET_META: &str = "UPDATE meta SET value = ? WHERE key = ?";
const DELETE_OLD: [&str; 2] = ["DELETE FROM journal_0", "DELETE FROM journal_1"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RotationBegun {
    /// The journal table (0 or 1) now receiving records and snapshots.
    pub table: usize,
    /// A rotation was already pending: nothing flipped, the pass starts again in `table`.
    pub restarted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RotationFinished {
    /// The emptied journal table.
    pub table: usize,
    pub rows_deleted: u64,
    /// The writer is blocked for this long (D-17b: 20 s period keeps it small).
    pub duration: Duration,
}

impl Writer {
    /// Step 1 of a rotation. Idempotent while a rotation is pending (see the module docs).
    /// Not retried on SQLITE_BUSY: the caller may call it again.
    pub async fn begin_rotation(&mut self) -> Result<RotationBegun, StoreError> {
        if self.rotating {
            return Ok(RotationBegun {
                table: self.active,
                restarted: true,
            });
        }
        let next = 1 - self.active;
        let mut tx = self.conn.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query(SET_META)
            .bind(next as i64)
            .bind(META_ACTIVE)
            .execute(&mut *tx)
            .await?;
        sqlx::query(SET_META)
            .bind(1_i64)
            .bind(META_ROTATING)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.active = next;
        self.rotating = true;
        self.stats.rotations_begun += 1;
        Ok(RotationBegun {
            table: next,
            restarted: false,
        })
    }

    /// Step 3: empty the old table and clear `rotating`, atomically. Call it only after the
    /// snapshot pass is committed. [`StoreError::NoRotationPending`] when nothing is pending.
    pub async fn finish_rotation(&mut self) -> Result<RotationFinished, StoreError> {
        if !self.rotating {
            return Err(StoreError::NoRotationPending);
        }
        let old = 1 - self.active;
        let started = Instant::now();
        let mut tx = self.conn.begin_with("BEGIN IMMEDIATE").await?;
        let rows_deleted = sqlx::query(DELETE_OLD[old])
            .execute(&mut *tx)
            .await?
            .rows_affected();
        sqlx::query(SET_META)
            .bind(0_i64)
            .bind(META_ROTATING)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.rotating = false;
        self.stats.rotations_finished += 1;
        Ok(RotationFinished {
            table: old,
            rows_deleted,
            duration: started.elapsed(),
        })
    }
}

enum State {
    /// Waiting for the next period; `None` means due immediately (pending after a restart).
    Idle {
        last: Option<Instant>,
    },
    Pending,
}

/// Rotation scheduling around a [`Writer`]. Time is injected (`now`), so it is deterministic.
///
/// Driver loop: `if rotator.due(now) { rotator.begin(&mut writer, now).await?; start the
/// snapshot pass }`, and when the pass is confirmed `rotator.confirm(&mut writer, now).await?`.
/// A failed pass is retried by calling `begin` again.
pub struct Rotator {
    period: Duration,
    state: State,
}

impl Rotator {
    /// A rotation left pending by a crash is due at once.
    pub fn new(writer: &Writer, period: Duration, now: Instant) -> Self {
        let last = (!writer.rotation_pending()).then_some(now);
        Self {
            period,
            state: State::Idle { last },
        }
    }

    pub fn is_pending(&self) -> bool {
        matches!(self.state, State::Pending)
    }

    /// True when a new rotation should start: idle and the period elapsed.
    pub fn due(&self, now: Instant) -> bool {
        match self.state {
            State::Idle { last: None } => true,
            State::Idle { last: Some(last) } => now.saturating_duration_since(last) >= self.period,
            State::Pending => false,
        }
    }

    /// Starts (or, after a failed pass, restarts) a rotation.
    pub async fn begin(&mut self, writer: &mut Writer) -> Result<RotationBegun, StoreError> {
        let begun = writer.begin_rotation().await?;
        self.state = State::Pending;
        Ok(begun)
    }

    /// Finishes the pending rotation; the next one is due `period` after `now`.
    pub async fn confirm(
        &mut self,
        writer: &mut Writer,
        now: Instant,
    ) -> Result<RotationFinished, StoreError> {
        if !self.is_pending() {
            return Err(StoreError::NoRotationPending);
        }
        let done = writer.finish_rotation().await?;
        self.state = State::Idle { last: Some(now) };
        Ok(done)
    }
}
