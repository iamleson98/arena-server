//! `arena-bot`: load generator and verifier for the arena server. It plays real games over TLS
//! WebSockets, keeps a [`ledger`] of everything it sent and received, and after the run checks
//! the server's archive, feed, ratings and metrics against that ledger ([`verify`]).
//! Scenarios live in [`scenario`]; `docs/RUNBOOK.md` "Load test" explains how to run them.

pub mod archive;
pub mod attach;
pub mod ctx;
pub mod frames;
pub mod harness;
pub mod hist;
pub mod ledger;
pub mod net;
pub mod player;
pub mod probe;
pub mod report;
pub mod rest;
pub mod rng;
pub mod scenario;
pub mod stats;
pub mod verify;
pub mod watcher;
