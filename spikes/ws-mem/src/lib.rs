//! Shared pieces of the ws-mem spike: wire constants and the TLS crypto provider.

use std::sync::Arc;

use rustls::crypto::{CryptoProvider, aws_lc_rs};

/// Client heartbeat frame (text).
pub const PING: &str = "p";
/// Server answer to a heartbeat (text).
pub const PONG: &str = "n";
/// Server answer to any other client text, a stand-in for a move ack.
pub const ACK: &str = "k";
/// A move-sized client message (UCI move plus a clock claim), text.
pub const MOVE_MSG: &str = "m e2e4 1234";

/// The aws-lc-rs provider. `no_pq` drops the hybrid ML-KEM key exchange so the handshake cost
/// of the classical groups can be compared with the rustls default.
pub fn provider(no_pq: bool) -> Arc<CryptoProvider> {
    let mut provider = aws_lc_rs::default_provider();
    if no_pq {
        provider.kx_groups = vec![aws_lc_rs::kx_group::X25519, aws_lc_rs::kx_group::SECP256R1];
    }
    Arc::new(provider)
}

/// Endpoint of the `i`-th listener: the server listens on `ports` consecutive ports so a single
/// client IP can open more than one ephemeral port range worth of connections to it.
pub fn port_for(base_port: u16, ports: u16, index: usize) -> u16 {
    base_port + (index % usize::from(ports)) as u16
}
