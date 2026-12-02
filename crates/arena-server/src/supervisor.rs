//! Fail-fast supervision of the core tasks.
//!
//! The shard runners, the journal driver, the checkpointer, the accept loop and the sweepers are
//! the process: if one of them ends or panics outside the per-game `catch_unwind` of the shard
//! core, the server is half dead (games that never advance, a journal that is never written)
//! while the sockets still look healthy. A task takes a [`CoreGuard`] when it is spawned and
//! holds it for its whole life; dropping the guard (normal return or unwinding) while the
//! process is not shutting down reports a [`CoreExit`]. The binary then marks the server
//! unready, flushes what it can and exits non-zero, so systemd restarts it and recovery runs
//! (`docs/ARCHITECTURE.md` §6).

use std::borrow::Cow;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::mpsc;

/// A core task that ended while the process was not shutting down.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreExit {
    pub task: String,
    /// The task ended by unwinding.
    pub panicked: bool,
}

struct Inner {
    stopping: AtomicBool,
    exits: mpsc::UnboundedSender<CoreExit>,
}

/// Hands out guards and records the start of an orderly shutdown (exits after it are expected).
#[derive(Clone)]
pub struct Supervisor {
    inner: Arc<Inner>,
}

/// The receiving side: the binary waits on [`Failures::next`] next to its signals.
pub struct Failures {
    exits: mpsc::UnboundedReceiver<CoreExit>,
}

impl Supervisor {
    pub fn new() -> (Self, Failures) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Self {
                inner: Arc::new(Inner {
                    stopping: AtomicBool::new(false),
                    exits: tx,
                }),
            },
            Failures { exits: rx },
        )
    }

    /// A supervisor nobody listens to (tests and tools that only need the guards to be inert).
    pub fn detached() -> Self {
        Self::new().0
    }

    /// Move the guard into the task: `async move { let _guard = guard; ... }`.
    pub fn guard(&self, task: impl Into<Cow<'static, str>>) -> CoreGuard {
        CoreGuard {
            inner: Arc::clone(&self.inner),
            task: task.into().into_owned(),
        }
    }

    /// From now on tasks may end: the process is stopping on purpose.
    pub fn begin_shutdown(&self) {
        self.inner.stopping.store(true, Ordering::Release);
    }

    pub fn is_shutting_down(&self) -> bool {
        self.inner.stopping.load(Ordering::Acquire)
    }
}

impl Failures {
    /// The next unexpected exit of a core task. Pends for ever when every supervisor handle is
    /// gone.
    pub async fn next(&mut self) -> CoreExit {
        match self.exits.recv().await {
            Some(exit) => exit,
            None => std::future::pending().await,
        }
    }
}

/// Held by a core task for its whole life; see the module docs.
pub struct CoreGuard {
    inner: Arc<Inner>,
    task: String,
}

impl Drop for CoreGuard {
    fn drop(&mut self) {
        if self.inner.stopping.load(Ordering::Acquire) {
            return;
        }
        let _ = self.inner.exits.send(CoreExit {
            task: std::mem::take(&mut self.task),
            panicked: std::thread::panicking(),
        });
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    async fn next_within(failures: &mut Failures) -> Option<CoreExit> {
        tokio::time::timeout(Duration::from_millis(500), failures.next())
            .await
            .ok()
    }

    #[tokio::test]
    async fn a_task_that_returns_or_panics_is_reported() {
        let (sup, mut failures) = Supervisor::new();
        let guard = sup.guard("returns");
        tokio::spawn(async move {
            let _guard = guard;
        });
        assert_eq!(
            next_within(&mut failures).await,
            Some(CoreExit {
                task: "returns".into(),
                panicked: false
            })
        );

        let guard = sup.guard(String::from("panics"));
        let joined = tokio::spawn(async move {
            let _guard = guard;
            panic!("core task bug");
        })
        .await;
        assert!(joined.is_err());
        assert_eq!(
            next_within(&mut failures).await,
            Some(CoreExit {
                task: "panics".into(),
                panicked: true
            })
        );
    }

    #[tokio::test]
    async fn exits_during_an_orderly_shutdown_are_silent() {
        let (sup, mut failures) = Supervisor::new();
        sup.begin_shutdown();
        assert!(sup.is_shutting_down());
        drop(sup.guard("shard-0"));
        assert_eq!(next_within(&mut failures).await, None);
    }

    #[tokio::test]
    async fn a_detached_supervisor_never_fails_a_task() {
        let sup = Supervisor::detached();
        drop(sup.guard("anything"));
    }
}
