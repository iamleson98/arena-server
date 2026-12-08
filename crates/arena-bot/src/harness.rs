//! Writing a server configuration (`gen-config`) and running the real `arena` binary as a child
//! process: start, wait for readiness, SIGKILL, restart on the same data directory, stop.

use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arena_server::auth::{TicketSigner, random_jti};
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use tokio::process::{Child, Command};

use crate::net::{Target, tls_connector};
use crate::rest::Api;

/// Sizes and knobs of a generated configuration.
#[derive(Clone, Debug)]
pub struct GenSpec {
    pub dir: PathBuf,
    pub max_sockets: usize,
    pub shards: u32,
    pub rotation_period_ms: u64,
    pub log_level: String,
    /// Fixed ports, or `None` to pick free ones.
    pub ws_port: Option<u16>,
    pub admin_port: Option<u16>,
    /// Extra names or IP addresses the test certificate is valid for (besides `localhost`).
    pub san: Vec<String>,
    /// `[spectate]` and `[pub]` values; `None` keeps the computed share or the server default.
    /// A loopback run sends every guest and public request from one address, so an audience
    /// run raises the per-address and per-network limits.
    pub max_guest_sockets: Option<usize>,
    pub guest_per_ip: Option<usize>,
    pub max_guests_per_game: Option<usize>,
    pub pub_rate_per_s: Option<u32>,
    pub pub_rate_burst: Option<u32>,
}

impl GenSpec {
    pub fn new(dir: &Path, max_sockets: usize) -> Self {
        Self {
            dir: dir.to_owned(),
            max_sockets,
            shards: 32,
            rotation_period_ms: 20_000,
            log_level: "info".to_owned(),
            ws_port: None,
            admin_port: None,
            san: Vec::new(),
            max_guest_sockets: None,
            guest_per_ip: None,
            max_guests_per_game: None,
            pub_rate_per_s: None,
            pub_rate_burst: None,
        }
    }
}

/// Most public HTTP connections a generated config allows (the server default).
const HTTP_CONNS: usize = 2_000;

/// How a generated config shares `max_sockets`: the handshakes in flight, the guest sockets and
/// the public HTTP connections must together fit (the server's config check).
fn socket_shares(spec: &GenSpec) -> Result<(usize, usize, usize), String> {
    let handshakes = HANDSHAKES.min(spec.max_sockets / 2);
    let rest = spec.max_sockets - handshakes;
    let guests = spec.max_guest_sockets.unwrap_or(rest / 2);
    let http = rest.saturating_sub(guests).min(HTTP_CONNS);
    if guests > rest || (spec.max_guest_sockets.is_some() && http < 64) {
        return Err(format!(
            "max_sockets {} leaves {rest} sockets beside the {handshakes} handshakes: too few for {guests} guest sockets and at least 64 HTTP connections",
            spec.max_sockets
        ));
    }
    Ok((handshakes, guests, http))
}

/// What `gen-config` wrote (the part that holds no secret is also printed as JSON).
pub struct Generated {
    pub config_path: PathBuf,
    pub db_path: PathBuf,
    pub ws: SocketAddr,
    pub admin: SocketAddr,
    pub api_key: String,
    pub cert: CertificateDer<'static>,
    pub signer: Arc<TicketSigner>,
}

/// The `kid` of the ticket key `gen-config` writes.
pub const GENERATED_KID: &str = "bot-1";

/// Most handshakes in flight in a generated config, the server default, below `max_sockets`.
const HANDSHAKES: usize = 1024;

/// What `gen-config` prints: where everything is, no secret value.
#[derive(Serialize, Deserialize)]
pub struct GeneratedInfo {
    pub config: PathBuf,
    pub data_dir: PathBuf,
    pub ws_addr: String,
    pub admin_addr: String,
    pub api_key_file: PathBuf,
    /// The certificate the server presents (`--ca-cert` for an attached run).
    pub ca_cert_file: PathBuf,
    /// The ticket signing secret (`--ticket-key-file`), mode 0600.
    pub ticket_key_file: PathBuf,
    /// `[[auth.keys]]` entry for the server's configuration.
    pub keyring_file: PathBuf,
    pub kid: String,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Writes `text` to a new file that only the owner can read (the ticket signing secret).
fn write_secret(path: &Path, text: &str) -> Result<(), String> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| io(&path.display().to_string(), e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| io(&path.display().to_string(), e))?;
    }
    writeln!(file, "{text}").map_err(|e| io(&path.display().to_string(), e))
}

fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

fn io(context: &str, error: impl std::fmt::Display) -> String {
    format!("{context}: {error}")
}

/// Writes `arena.toml`, a self-signed certificate (valid for `localhost`), the ticket keyring
/// entry, the resume and API keys and an empty data directory into `spec.dir`. The admission
/// limits are raised far above anything one machine's loopback produces, so the run measures
/// the server and not the per-network abuse limits (they are kept for the unit tests of
/// `admission`); the lobby rate limit is lifted for the same reason.
pub fn generate(spec: &GenSpec) -> Result<Generated, String> {
    let dir = &spec.dir;
    let tls_dir = dir.join("tls");
    let data = dir.join("data");
    std::fs::create_dir_all(&tls_dir).map_err(|e| io("create tls dir", e))?;
    std::fs::create_dir_all(&data).map_err(|e| io("create data dir", e))?;
    let names: Vec<String> = std::iter::once("localhost".to_owned())
        .chain(spec.san.iter().cloned())
        .collect();
    let cert =
        rcgen::generate_simple_self_signed(names).map_err(|e| io("generate certificate", e))?;
    let write = |path: &Path, text: &str| {
        std::fs::write(path, text).map_err(|e| io(&path.display().to_string(), e))
    };
    write(&tls_dir.join("cert.pem"), &cert.cert.pem())?;
    write(&tls_dir.join("key.pem"), &cert.signing_key.serialize_pem())?;
    let (signer, public) =
        TicketSigner::generate(GENERATED_KID).map_err(|e| io("ticket key", e))?;
    write_secret(&dir.join("ticket-signing.key"), &signer.secret_hex())?;
    write(
        &dir.join("keyring.toml"),
        &format!(
            "# The public half of ticket-signing.key: add it to the server's configuration.\n\
             [[auth.keys]]\nkid = \"{GENERATED_KID}\"\npublic_key = \"{}\"\n",
            hex(&public)
        ),
    )?;
    let resume_key = format!("{}{}", random_jti(), random_jti());
    let api_key = format!("{}{}", random_jti(), random_jti());
    write(&dir.join("resume.key"), &resume_key)?;
    write(&dir.join("api.key"), &api_key)?;
    let ws_port = match spec.ws_port {
        Some(port) => port,
        None => free_port().map_err(|e| io("free port", e))?,
    };
    let admin_port = match spec.admin_port {
        Some(port) => port,
        None => free_port().map_err(|e| io("free port", e))?,
    };
    let db_path = data.join("arena.db");
    // Guests, public HTTP connections and handshakes in flight must leave the players their
    // sockets (config check).
    let (handshakes, guests, http) = socket_shares(spec)?;
    let mut spectate = format!("max_guest_sockets = {guests}\n");
    if let Some(n) = spec.guest_per_ip {
        spectate.push_str(&format!("guest_per_ip = {n}\n"));
    }
    if let Some(n) = spec.max_guests_per_game {
        spectate.push_str(&format!("max_guests_per_game = {n}\n"));
    }
    let mut pub_section = format!("max_http_conns = {http}\n");
    if let Some(n) = spec.pub_rate_per_s {
        pub_section.push_str(&format!("rate_per_s = {n}\n"));
    }
    if let Some(n) = spec.pub_rate_burst {
        pub_section.push_str(&format!("rate_burst = {n}\n"));
    }
    let toml = format!(
        r#"# Generated by arena-bot gen-config. Load-test limits: see docs/RUNBOOK.md "Load test".
[listen]
ws_addr = "127.0.0.1:{ws_port}"
admin_addr = "127.0.0.1:{admin_port}"

[tls]
cert_file = "{cert}"
key_file = "{key}"

[auth]
resume_key_file = "{resume}"

[[auth.keys]]
kid = "{GENERATED_KID}"
public_key = "{public}"

[limits]
max_sockets = {max_sockets}
per_ip_sockets = 1000000
new_conn_per_s = 1000000
new_conn_burst = 1000000
handshakes_per_net = 1024
handshake_concurrency = {handshakes}

[spectate]
{spectate}
[pub]
{pub_section}
[shards]
count = {shards}

[store]
path = "{db}"
rotation_period_ms = {rotation}

[lobby]
rate_per_min = 1000000
same_network_rated = false   # every bot connects from this one box

[api]
key_file = "{api}"
rate_per_s = 100000
rate_burst = 100000
read_concurrency = 16

[log]
level = "{level}"
"#,
        cert = tls_dir.join("cert.pem").display(),
        key = tls_dir.join("key.pem").display(),
        resume = dir.join("resume.key").display(),
        public = hex(&public),
        max_sockets = spec.max_sockets,
        handshakes = handshakes,
        shards = spec.shards,
        db = db_path.display(),
        rotation = spec.rotation_period_ms,
        api = dir.join("api.key").display(),
        level = spec.log_level,
    );
    let config_path = dir.join("arena.toml");
    write(&config_path, &toml)?;
    Ok(Generated {
        config_path,
        db_path,
        ws: SocketAddr::from(([127, 0, 0, 1], ws_port)),
        admin: SocketAddr::from(([127, 0, 0, 1], admin_port)),
        api_key,
        cert: cert.cert.der().clone(),
        signer: Arc::new(signer),
    })
}

impl Generated {
    pub fn info(&self, dir: &Path) -> GeneratedInfo {
        GeneratedInfo {
            config: self.config_path.clone(),
            data_dir: dir.join("data"),
            ws_addr: self.ws.to_string(),
            admin_addr: self.admin.to_string(),
            api_key_file: dir.join("api.key"),
            ca_cert_file: dir.join("tls").join("cert.pem"),
            ticket_key_file: dir.join("ticket-signing.key"),
            keyring_file: dir.join("keyring.toml"),
            kid: GENERATED_KID.to_owned(),
        }
    }

    pub fn target(&self, resume_tls: bool) -> Result<Target, String> {
        Ok(Target {
            ws: self.ws,
            admin: self.admin,
            api_key: self.api_key.clone(),
            server_name: "localhost".to_owned(),
            tls: tls_connector(&self.cert, resume_tls)?,
            signer: Arc::clone(&self.signer),
        })
    }
}

/// Reads of `/proc` for the server process; all `None` off Linux.
pub mod proc {
    use std::path::Path;

    pub fn rss_kb(pid: u32) -> Option<u64> {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
        line.split_whitespace().nth(1)?.parse().ok()
    }

    /// User plus system CPU time in clock ticks (100 per second on Linux).
    pub fn cpu_ticks(pid: u32) -> Option<u64> {
        cpu_ticks_of(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
    }

    /// `utime + stime` of the text of a `/proc/PID/stat`.
    pub fn cpu_ticks_of(stat: &str) -> Option<u64> {
        let after_comm = stat.rsplit_once(')')?.1;
        let fields: Vec<&str> = after_comm.split_whitespace().collect();
        Some(fields.get(11)?.parse::<u64>().ok()? + fields.get(12)?.parse::<u64>().ok()?)
    }

    pub fn wal_bytes(db: &Path) -> Option<u64> {
        let mut name = db.as_os_str().to_owned();
        name.push("-wal");
        std::fs::metadata(name).ok().map(|m| m.len())
    }

    /// The soft open-file limit of this process.
    pub fn nofile_soft() -> Option<u64> {
        let limits = std::fs::read_to_string("/proc/self/limits").ok()?;
        let line = limits.lines().find(|l| l.starts_with("Max open files"))?;
        let soft = line.split_whitespace().nth(3)?;
        if soft == "unlimited" {
            Some(u64::MAX)
        } else {
            soft.parse().ok()
        }
    }
}

/// The `arena` binary as a child process on a generated configuration.
pub struct Server {
    bin: PathBuf,
    config: PathBuf,
    log: PathBuf,
    pub db: PathBuf,
    api: Api,
    child: Option<Child>,
}

impl Server {
    pub fn new(bin: &Path, generated: &Generated, log: &Path) -> Self {
        Self {
            bin: bin.to_owned(),
            config: generated.config_path.clone(),
            log: log.to_owned(),
            db: generated.db_path.clone(),
            api: Api::new(generated.admin, &generated.api_key),
            child: None,
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().and_then(Child::id)
    }

    fn spawn(&mut self) -> Result<(), String> {
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log)
            .map_err(|e| io("open server log", e))?;
        let child = Command::new(&self.bin)
            .arg("--config")
            .arg(&self.config)
            .stdin(Stdio::null())
            .stdout(Stdio::from(
                log.try_clone().map_err(|e| io("clone log", e))?,
            ))
            .stderr(Stdio::from(log))
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| io(&self.bin.display().to_string(), e))?;
        self.child = Some(child);
        Ok(())
    }

    /// Starts the server and waits until `/readyz` answers 200; returns how long that took. A
    /// server that exits early (a restart may find its admin port still in TIME_WAIT) is
    /// started again until `timeout` is over.
    pub async fn start(&mut self, timeout: Duration) -> Result<Duration, String> {
        let begun = Instant::now();
        loop {
            self.spawn()?;
            loop {
                if self.api.ready().await {
                    return Ok(begun.elapsed());
                }
                let exited = match self.child.as_mut() {
                    Some(child) => child.try_wait().map_err(|e| io("wait", e))?,
                    None => return Err("the server is not running".to_owned()),
                };
                if let Some(status) = exited {
                    if begun.elapsed() > timeout {
                        return Err(format!(
                            "the server exited ({status}); see {}",
                            self.log.display()
                        ));
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    break;
                }
                if begun.elapsed() > timeout {
                    return Err(format!(
                        "not ready after {timeout:?}; see {}",
                        self.log.display()
                    ));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }

    /// SIGKILL. Returns the Unix ms at which the signal was sent.
    pub async fn kill(&mut self) -> Result<u64, String> {
        let child = self.child.as_mut().ok_or("the server is not running")?;
        let at = arena_server::conn::unix_ms();
        child.start_kill().map_err(|e| io("kill", e))?;
        child.wait().await.map_err(|e| io("wait", e))?;
        self.child = None;
        Ok(at)
    }

    /// SIGTERM and wait for a clean exit; `Ok(true)` when the exit status was success.
    pub async fn stop(&mut self, timeout: Duration) -> Result<bool, String> {
        let Some(mut child) = self.child.take() else {
            return Ok(true);
        };
        if let Some(pid) = child.id() {
            let _ = Command::new("kill")
                .arg("-TERM")
                .arg(pid.to_string())
                .status()
                .await;
        }
        match tokio::time::timeout(timeout, child.wait()).await {
            Ok(status) => Ok(status.map_err(|e| io("wait", e))?.success()),
            Err(_) => {
                let _ = child.start_kill();
                Ok(false)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arena_server::auth::{Auth, TicketSpec};
    use arena_server::config::Config;
    use arena_server::conn::unix_ms;

    #[test]
    fn the_written_key_file_signs_tickets_the_generated_keyring_accepts() {
        let dir = tempfile::tempdir().unwrap();
        let generated = generate(&GenSpec::new(dir.path(), 100)).unwrap();
        let info = generated.info(dir.path());
        let signer = TicketSigner::from_secret_file(&info.kid, &info.ticket_key_file).unwrap();
        let config = Config::load(Some(&generated.config_path), std::iter::empty()).unwrap();
        let auth = Auth::from_config(&config.auth, unix_ms()).unwrap();
        let ticket = signer.sign(&TicketSpec::new(77, "p77", unix_ms()));
        assert_eq!(auth.verify_ticket(&ticket, unix_ms()).unwrap().user, 77);
        // The keyring.toml snippet is the same public key the generated configuration holds.
        let snippet = std::fs::read_to_string(&info.keyring_file).unwrap();
        let toml = std::fs::read_to_string(&generated.config_path).unwrap();
        let public_line = snippet
            .lines()
            .find(|l| l.starts_with("public_key"))
            .unwrap();
        assert!(toml.contains(public_line));
        assert!(snippet.contains(&format!("kid = \"{GENERATED_KID}\"")));
    }

    #[cfg(unix)]
    #[test]
    fn the_secret_stays_private_and_out_of_the_printed_info() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let generated = generate(&GenSpec::new(dir.path(), 100)).unwrap();
        let info = generated.info(dir.path());
        let mode = std::fs::metadata(&info.ticket_key_file)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        let secret = generated.signer.secret_hex();
        let printed = serde_json::to_string(&info).unwrap();
        assert!(!printed.contains(&secret) && !printed.contains(&generated.api_key));
        assert!(
            !std::fs::read_to_string(&generated.config_path)
                .unwrap()
                .contains(&secret)
        );
    }
}
