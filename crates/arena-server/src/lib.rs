//! The arena game server: shard core, wire frames, the socket layer (tickets, admission,
//! registry, TLS WebSocket) and the persistence wiring (journal driver, rotation, start-up
//! recovery, shutdown, supervision, backups), the lobby and the REST API of the portal.

pub mod admin;
pub mod admission;
pub mod archive_answer;
pub mod auth;
pub mod backup;
pub mod bucket;
pub mod close;
pub mod config;
pub mod conn;
pub mod driver;
pub mod expose;
pub mod fdlimit;
pub mod journal_double;
pub mod lobby;
pub mod metrics;
pub mod notify;
pub mod public;
pub mod registry;
pub mod reload;
pub mod rest;
pub mod rotate;
pub mod season_task;
pub mod serve;
pub mod server;
pub mod shard;
pub mod startup;
#[cfg(test)]
mod store_double;
pub mod store_metrics;
pub mod supervisor;
pub mod tls;
pub mod viewer;
pub mod wire;
