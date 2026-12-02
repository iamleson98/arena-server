//! ws-mem spike server: TLS WebSockets with the ARCHITECTURE section 3 socket layer, measured
//! for memory (idle sockets), CPU per delivered frame (fan-out) and handshake CPU.

mod args;
mod counters;
mod fastws;
mod registry;
mod serve;
mod socket;
mod stats;
mod tasks;
mod tls;

use std::sync::Arc;

use clap::Parser;
use tikv_jemallocator::Jemalloc;
use tokio::net::TcpListener;

use args::Args;
use counters::Counters;
use registry::Registry;

#[global_allocator]
static ALLOC: Jemalloc = Jemalloc;

/// Shared state of every connection task.
pub struct App {
    pub args: Args,
    pub registry: Registry,
    pub counters: Counters,
}

fn main() {
    let args = Args::parse();
    let mut runtime = tokio::runtime::Builder::new_multi_thread();
    runtime.enable_all();
    if let Some(workers) = args.workers {
        runtime.worker_threads(workers);
    }
    runtime.build().expect("tokio runtime").block_on(run(args));
}

async fn run(args: Args) {
    let acceptor = tls::acceptor(args.no_pq);
    let app = Arc::new(App {
        registry: Registry::new(args.registry_shards),
        counters: Counters::default(),
        args,
    });

    for shard in 0..app.registry.shard_count() {
        tokio::spawn(tasks::sweeper(Arc::clone(&app), shard));
    }
    if app.args.fanout_k > 0 {
        tokio::spawn(tasks::fanout(Arc::clone(&app)));
    }
    tokio::spawn(stats::run(Arc::clone(&app)));

    for index in 0..app.args.ports {
        let port = app.args.base_port + index;
        let listener = TcpListener::bind((app.args.bind, port))
            .await
            .expect("bind listener");
        tokio::spawn(serve::accept_loop(
            listener,
            Arc::clone(&app),
            acceptor.clone(),
        ));
    }
    println!(
        "listening variant={:?} base_port={} ports={}",
        app.args.variant, app.args.base_port, app.args.ports
    );

    tokio::signal::ctrl_c().await.expect("ctrl-c handler");
}
