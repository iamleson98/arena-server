//! ws-mem spike load generator: opens TLS WebSockets and either keeps them idle on the
//! heartbeat (`idle`, optionally sending a move-sized message every T seconds) or opens and
//! closes them as fast as it can to measure handshake cost (`churn`).

use std::collections::VecDeque;
use std::error::Error;
use std::future::pending;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Duration;

use clap::{Parser, ValueEnum};
use futures_util::{SinkExt, StreamExt};
use rustls::client::Resumption;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, SignatureScheme};
use tokio::net::{TcpSocket, TcpStream};
use tokio::time::{Instant, interval, interval_at, sleep};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::tungstenite::protocol::{Message, WebSocketConfig};
use tokio_tungstenite::{WebSocketStream, client_async_with_config};

/// Local port window used by `--reuse-local-ports`.
const LOCAL_PORT_FIRST: u16 = 32768;
const LOCAL_PORTS: usize = 32768;

type BoxError = Box<dyn Error + Send + Sync>;
type Ws = WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>;

#[derive(Clone, Copy, Debug, ValueEnum)]
enum Mode {
    Idle,
    Churn,
}

#[derive(Parser, Debug)]
#[command(about = "TLS WebSocket load generator for the ws-mem spike")]
struct Args {
    #[arg(long, value_enum, default_value = "idle")]
    mode: Mode,
    #[arg(long, default_value = "127.0.0.1")]
    host: IpAddr,
    /// Source addresses to bind client sockets to, round robin (comma separated). Each distinct
    /// (source address, server address, server port) has its own ephemeral port range.
    #[arg(long, value_delimiter = ',')]
    source_ips: Vec<IpAddr>,
    /// Bind client sockets to explicit local ports with SO_REUSEPORT, so each (source, server
    /// port) pair reuses the same 32k local ports. macOS hands out ephemeral ports per local
    /// address only (about 16k), which otherwise caps one source address at 16k connections.
    #[arg(long)]
    reuse_local_ports: bool,
    #[arg(long, default_value_t = 9443)]
    base_port: u16,
    #[arg(long, default_value_t = 8)]
    ports: u16,
    /// Idle mode: connections to open.
    #[arg(long, default_value_t = 1000)]
    conns: usize,
    /// Idle mode: new connections per second.
    #[arg(long, default_value_t = 500)]
    ramp_per_sec: usize,
    /// Idle mode: seconds to keep the connections once all are open (or failed).
    #[arg(long, default_value_t = 30)]
    hold_secs: u64,
    #[arg(long, default_value_t = 10)]
    hb_secs: u64,
    /// Idle mode: also send a move-sized message every this many seconds (0 = off).
    #[arg(long, default_value_t = 0)]
    move_every_secs: u64,
    /// Churn mode: concurrent open-then-close workers.
    #[arg(long, default_value_t = 32)]
    churn_workers: usize,
    #[arg(long, default_value_t = 20)]
    churn_secs: u64,
    #[arg(long)]
    no_pq: bool,
}

/// Log-linear histogram (four buckets per power of two) of microsecond values.
struct Hist {
    buckets: [AtomicU64; 160],
}

impl Hist {
    fn new() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }

    fn index(us: u64) -> usize {
        if us < 4 {
            return us as usize;
        }
        let msb = 63 - us.leading_zeros();
        (4 * (u64::from(msb) - 1) + ((us >> (msb - 2)) & 3)) as usize
    }

    fn upper_bound_us(index: usize) -> u64 {
        if index < 4 {
            return index as u64;
        }
        let shift = index as u32 / 4 - 1;
        ((4 + index as u64 % 4) << shift) + (1 << shift) - 1
    }

    fn record(&self, elapsed: Duration) {
        let index = Self::index(elapsed.as_micros() as u64).min(self.buckets.len() - 1);
        self.buckets[index].fetch_add(1, Relaxed);
    }

    /// Upper bound, in milliseconds, of the bucket holding quantile `q`.
    fn quantile_ms(&self, q: f64) -> f64 {
        let counts: Vec<u64> = self.buckets.iter().map(|b| b.load(Relaxed)).collect();
        let total: u64 = counts.iter().sum();
        let target = ((total as f64) * q).ceil().max(1.0) as u64;
        let mut seen = 0;
        for (index, count) in counts.iter().enumerate() {
            seen += count;
            if seen >= target {
                return Self::upper_bound_us(index) as f64 / 1000.0;
            }
        }
        0.0
    }
}

struct Shared {
    connected: AtomicU64,
    failed: AtomicU64,
    dropped: AtomicU64,
    completed: AtomicU64,
    answers: AtomicU64,
    fanout_frames: AtomicU64,
    handshake: Hist,
    rtt: Hist,
}

#[derive(Debug)]
struct AcceptAnyCert(Arc<CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCert {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// The server's certificate is self-signed per run, so the verifier accepts any; resumption is
/// off so every handshake is a full one.
fn connector(no_pq: bool) -> TlsConnector {
    let provider = ws_mem::provider(no_pq);
    let mut config = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .expect("protocol versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAnyCert(provider)))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config.resumption = Resumption::disabled();
    TlsConnector::from(Arc::new(config))
}

/// TCP connect, full TLS handshake, WebSocket upgrade.
async fn connect(args: &Args, tls: &TlsConnector, index: usize) -> Result<Ws, BoxError> {
    let port = ws_mem::port_for(args.base_port, args.ports, index);
    let socket = TcpSocket::new_v4()?;
    let source = match args.source_ips.as_slice() {
        [] => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        ips => ips[(index / usize::from(args.ports)) % ips.len()],
    };
    if args.reuse_local_ports {
        socket.set_reuseport(true)?;
        let local_port = LOCAL_PORT_FIRST + (index / usize::from(args.ports) % LOCAL_PORTS) as u16;
        socket.bind(SocketAddr::new(source, local_port))?;
    } else if !args.source_ips.is_empty() {
        socket.bind(SocketAddr::new(source, 0))?;
    }
    let tcp = socket.connect(SocketAddr::new(args.host, port)).await?;
    tcp.set_nodelay(true)?;
    let tls = tls.connect(ServerName::try_from("localhost")?, tcp).await?;
    let config = WebSocketConfig::default()
        .read_buffer_size(4 * 1024)
        .write_buffer_size(0);
    let (ws, _) =
        client_async_with_config(format!("wss://localhost:{port}/ws"), tls, Some(config)).await?;
    Ok(ws)
}

async fn idle_conn(index: usize, args: Arc<Args>, tls: TlsConnector, shared: Arc<Shared>) {
    let started = Instant::now();
    let Ok(mut ws) = connect(&args, &tls, index).await else {
        shared.failed.fetch_add(1, Relaxed);
        return;
    };
    shared.handshake.record(started.elapsed());
    shared.connected.fetch_add(1, Relaxed);

    let heartbeat = Duration::from_secs(args.hb_secs);
    // Spread the first heartbeats over one period so they do not arrive as a burst.
    let offset = heartbeat.mul_f64((index % 1000) as f64 / 1000.0);
    let mut heartbeats = interval_at(Instant::now() + offset, heartbeat);
    let mut moves = (args.move_every_secs > 0).then(|| {
        interval_at(
            Instant::now() + offset,
            Duration::from_secs(args.move_every_secs),
        )
    });
    let mut in_flight: VecDeque<Instant> = VecDeque::new();

    loop {
        tokio::select! {
            _ = heartbeats.tick() => {
                if ws.send(Message::text(ws_mem::PING)).await.is_err() { break }
                in_flight.push_back(Instant::now());
            }
            _ = async {
                match moves.as_mut() {
                    Some(moves) => moves.tick().await,
                    None => pending().await,
                }
            } => {
                if ws.send(Message::text(ws_mem::MOVE_MSG)).await.is_err() { break }
                in_flight.push_back(Instant::now());
            }
            inbound = ws.next() => match inbound {
                Some(Ok(Message::Text(_))) => {
                    if let Some(sent) = in_flight.pop_front() {
                        shared.rtt.record(sent.elapsed());
                    }
                    shared.answers.fetch_add(1, Relaxed);
                }
                Some(Ok(Message::Binary(_))) => { shared.fanout_frames.fetch_add(1, Relaxed); }
                Some(Ok(_)) => {}
                _ => break,
            }
        }
    }
    shared.connected.fetch_sub(1, Relaxed);
    shared.dropped.fetch_add(1, Relaxed);
}

async fn churn_worker(worker: usize, args: Arc<Args>, tls: TlsConnector, shared: Arc<Shared>) {
    let deadline = Instant::now() + Duration::from_secs(args.churn_secs);
    let mut round = 0;
    while Instant::now() < deadline {
        let started = Instant::now();
        match connect(&args, &tls, worker + round).await {
            Ok(mut ws) => {
                shared.handshake.record(started.elapsed());
                shared.completed.fetch_add(1, Relaxed);
                let _ = ws.close(None).await;
            }
            Err(_) => {
                shared.failed.fetch_add(1, Relaxed);
                sleep(Duration::from_millis(10)).await;
            }
        }
        round += args.churn_workers;
    }
}

fn report(label: &str, start: Instant, shared: &Shared) {
    println!(
        "{label} t={:.1} connected={} failed={} dropped={} completed={} answers={} fanout_frames={} \
         hs_p50_ms={:.1} hs_p99_ms={:.1} rtt_p50_ms={:.2} rtt_p99_ms={:.2}",
        start.elapsed().as_secs_f64(),
        shared.connected.load(Relaxed),
        shared.failed.load(Relaxed),
        shared.dropped.load(Relaxed),
        shared.completed.load(Relaxed),
        shared.answers.load(Relaxed),
        shared.fanout_frames.load(Relaxed),
        shared.handshake.quantile_ms(0.5),
        shared.handshake.quantile_ms(0.99),
        shared.rtt.quantile_ms(0.5),
        shared.rtt.quantile_ms(0.99),
    );
}

#[tokio::main]
async fn main() {
    let args = Arc::new(Args::parse());
    let tls = connector(args.no_pq);
    let shared = Arc::new(Shared {
        connected: AtomicU64::new(0),
        failed: AtomicU64::new(0),
        dropped: AtomicU64::new(0),
        completed: AtomicU64::new(0),
        answers: AtomicU64::new(0),
        fanout_frames: AtomicU64::new(0),
        handshake: Hist::new(),
        rtt: Hist::new(),
    });
    let start = Instant::now();

    match args.mode {
        Mode::Idle => {
            let ramp = tokio::spawn(ramp(Arc::clone(&args), tls, Arc::clone(&shared)));
            let mut ticker = interval(Duration::from_secs(1));
            let mut settled_at: Option<Instant> = None;
            loop {
                ticker.tick().await;
                report("progress", start, &shared);
                let opened = shared.connected.load(Relaxed)
                    + shared.failed.load(Relaxed)
                    + shared.dropped.load(Relaxed);
                if ramp.is_finished() && opened >= args.conns as u64 {
                    let since = *settled_at.get_or_insert_with(Instant::now);
                    if since.elapsed() >= Duration::from_secs(args.hold_secs) {
                        break;
                    }
                }
            }
        }
        Mode::Churn => {
            let workers: Vec<_> = (0..args.churn_workers)
                .map(|w| {
                    tokio::spawn(churn_worker(
                        w,
                        Arc::clone(&args),
                        tls.clone(),
                        Arc::clone(&shared),
                    ))
                })
                .collect();
            for worker in workers {
                let _ = worker.await;
            }
        }
    }
    report("summary", start, &shared);
}

/// Opens `conns` connections at `ramp_per_sec`, in batches every 10 ms.
async fn ramp(args: Arc<Args>, tls: TlsConnector, shared: Arc<Shared>) {
    let per_batch = (args.ramp_per_sec / 100).max(1);
    let mut ticker = interval(Duration::from_millis(10));
    let mut next = 0;
    while next < args.conns {
        ticker.tick().await;
        for index in next..(next + per_batch).min(args.conns) {
            tokio::spawn(idle_conn(
                index,
                Arc::clone(&args),
                tls.clone(),
                Arc::clone(&shared),
            ));
        }
        next += per_batch;
    }
}
