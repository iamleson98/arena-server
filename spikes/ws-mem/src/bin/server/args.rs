use std::net::IpAddr;

use clap::{Parser, ValueEnum};

/// Which WebSocket implementation and socket configuration the server uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum Variant {
    /// axum 0.8 `WebSocketUpgrade`, ARCHITECTURE section 3 socket configuration.
    AxumTuned,
    /// axum 0.8 `WebSocketUpgrade`, tokio-tungstenite defaults (128 KiB buffers).
    AxumDefault,
    /// fastwebsockets 0.10 on the same hyper and rustls stack.
    Fastws,
}

#[derive(Parser, Debug)]
#[command(about = "TLS WebSocket server for the ws-mem spike")]
pub struct Args {
    #[arg(long, value_enum, default_value = "axum-tuned")]
    pub variant: Variant,
    /// Address to listen on; `0.0.0.0` when the load comes from other hosts.
    #[arg(long, default_value = "127.0.0.1")]
    pub bind: IpAddr,
    /// First listening port; `--ports` consecutive ports are bound.
    #[arg(long, default_value_t = 9443)]
    pub base_port: u16,
    #[arg(long, default_value_t = 8)]
    pub ports: u16,
    #[arg(long, default_value_t = 64)]
    pub registry_shards: usize,
    #[arg(long, default_value_t = 5)]
    pub sweep_secs: u64,
    /// A socket silent for longer than this is closed by the sweeper.
    #[arg(long, default_value_t = 30)]
    pub idle_timeout_secs: u32,
    /// Sockets that receive one fan-out frame per tick; 0 disables the fan-out.
    #[arg(long, default_value_t = 0)]
    pub fanout_k: usize,
    #[arg(long, default_value_t = 100)]
    pub fanout_interval_ms: u64,
    #[arg(long, default_value_t = 60)]
    pub fanout_bytes: usize,
    /// The fan-out waits until this many sockets are open ...
    #[arg(long, default_value_t = 0)]
    pub fanout_after_sockets: u64,
    /// ... and then this many more seconds, so an idle window can be measured first.
    #[arg(long, default_value_t = 20)]
    pub fanout_delay_secs: u64,
    #[arg(long, default_value_t = 1)]
    pub stats_secs: u64,
    /// Offer only classical key exchange groups (no ML-KEM hybrid).
    #[arg(long)]
    pub no_pq: bool,
    /// Tokio worker threads; default is one per core.
    #[arg(long)]
    pub workers: Option<usize>,
}
