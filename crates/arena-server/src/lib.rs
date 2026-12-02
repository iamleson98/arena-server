//! The arena game server: shard core, wire frames, and the socket layer (tickets, admission,
//! registry, TLS WebSocket). Lobby, REST and metrics exposition come in later slices.

pub mod admin;
pub mod admission;
pub mod auth;
pub mod bucket;
pub mod close;
pub mod config;
pub mod conn;
pub mod fdlimit;
pub mod journal_double;
pub mod metrics;
pub mod registry;
pub mod reload;
pub mod serve;
pub mod server;
pub mod shard;
pub mod tls;
pub mod wire;
