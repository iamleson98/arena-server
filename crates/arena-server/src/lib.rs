//! The arena game server: shard core, wire frames, the socket layer (tickets, admission,
//! registry, TLS WebSocket) and the persistence wiring (journal driver, rotation, start-up
//! recovery, shutdown, supervision, backups). The lobby and REST routes are slice 7b.

pub mod admin;
pub mod admission;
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
pub mod metrics;
pub mod registry;
pub mod reload;
pub mod rotate;
pub mod serve;
pub mod server;
pub mod shard;
pub mod startup;
pub mod store_metrics;
pub mod supervisor;
pub mod tls;
pub mod wire;
