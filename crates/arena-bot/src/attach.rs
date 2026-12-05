//! Attach mode: driving and verifying a server this bot did not start (a VPS), over the real
//! network. Everything the local harness knows by construction (addresses, keys, the
//! certificate) comes from flags here, is validated before anything connects, and a run
//! refuses a server that somebody else is playing on.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use arena_server::auth::TicketSigner;
use tokio::net::lookup_host;

use crate::net::{Target, tls_connector_ca_file, tls_connector_insecure};
use crate::report::AttachInfo;
use crate::rest::Api;

/// The flags of an attached run, as the user gave them.
#[derive(Clone, Debug, Default)]
pub struct AttachArgs {
    /// `https://HOST[:PORT]` of the WebSocket listener.
    pub attach: String,
    /// `http://HOST:PORT` of the admin listener (REST and `/metrics`), often an `ssh -L` tunnel.
    pub admin_url: Option<String>,
    pub api_key_file: Option<PathBuf>,
    pub ticket_key_file: Option<PathBuf>,
    pub kid: Option<String>,
    pub ca_cert: Option<PathBuf>,
    pub insecure_skip_verify: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trust {
    /// Trust the certificates in this PEM file.
    CaFile(PathBuf),
    /// Trust any certificate.
    Insecure,
}

/// Validated attach flags; nothing was read or resolved yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachSpec {
    pub host: String,
    pub port: u16,
    pub admin_host: String,
    pub admin_port: u16,
    pub api_key_file: PathBuf,
    pub ticket_key_file: PathBuf,
    pub kid: String,
    pub trust: Trust,
}

/// `scheme://host[:port][/]` into host and port; anything else (a path, a query, user info) is
/// an error, so a typo is not silently dropped.
fn split_url(url: &str, scheme: &str, default_port: Option<u16>) -> Result<(String, u16), String> {
    let rest = url
        .strip_prefix(&format!("{scheme}://"))
        .ok_or_else(|| format!("{url:?} must start with {scheme}://"))?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() || rest.contains(['/', '?', '#', '@']) {
        return Err(format!(
            "{url:?} must be {scheme}://HOST[:PORT] and nothing else"
        ));
    }
    if rest.starts_with('[') {
        return Err(format!(
            "{url:?}: IPv6 addresses are not supported, use IPv4 or a name"
        ));
    }
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (
            host,
            Some(
                port.parse::<u16>()
                    .ok()
                    .filter(|p| *p != 0)
                    .ok_or_else(|| format!("{url:?}: {port:?} is not a port"))?,
            ),
        ),
        None => (rest, None),
    };
    if host.is_empty() {
        return Err(format!("{url:?} has no host"));
    }
    let port = port
        .or(default_port)
        .ok_or_else(|| format!("{url:?} needs a port"))?;
    Ok((host.to_owned(), port))
}

impl AttachSpec {
    pub fn parse(args: &AttachArgs) -> Result<Self, String> {
        let (host, port) = split_url(&args.attach, "https", Some(443))?;
        let admin_url = args
            .admin_url
            .as_deref()
            .ok_or("--attach needs --admin-url (http://HOST:PORT of the admin listener, for example an ssh -L tunnel)")?;
        let (admin_host, admin_port) = split_url(admin_url, "http", None)?;
        let trust = match (&args.ca_cert, args.insecure_skip_verify) {
            (Some(_), true) => {
                return Err("--ca-cert and --insecure-skip-verify exclude each other".to_owned());
            }
            (Some(path), false) => Trust::CaFile(path.clone()),
            (None, true) => Trust::Insecure,
            (None, false) => {
                return Err("--attach needs --ca-cert FILE (the server's certificate, or a CA bundle such as /etc/ssl/certs/ca-certificates.crt) or, for a self-signed test node only, --insecure-skip-verify".to_owned());
            }
        };
        let need = |value: &Option<PathBuf>, flag: &str| {
            value
                .clone()
                .ok_or_else(|| format!("--attach needs {flag}"))
        };
        let kid = args
            .kid
            .clone()
            .filter(|k| !k.is_empty())
            .ok_or("--attach needs --kid (the key id the server's [[auth.keys]] lists)")?;
        Ok(Self {
            host,
            port,
            admin_host,
            admin_port,
            api_key_file: need(&args.api_key_file, "--api-key-file")?,
            ticket_key_file: need(&args.ticket_key_file, "--ticket-key-file")?,
            kid,
            trust,
        })
    }

    pub fn info(&self) -> AttachInfo {
        AttachInfo {
            host: self.host.clone(),
            port: self.port,
            tls_verified: self.trust != Trust::Insecure,
        }
    }

    /// Reads the keys, resolves both addresses and builds the TLS connector.
    pub async fn target(&self, resume_tls: bool) -> Result<Target, String> {
        let key = std::fs::read_to_string(&self.api_key_file)
            .map_err(|e| format!("{}: {e}", self.api_key_file.display()))?;
        let api_key = key.trim().to_owned();
        if api_key.is_empty() {
            return Err(format!("{} is empty", self.api_key_file.display()));
        }
        let signer = TicketSigner::from_secret_file(&self.kid, &self.ticket_key_file)
            .map_err(|e| e.to_string())?;
        let tls = match &self.trust {
            Trust::CaFile(path) => tls_connector_ca_file(path, resume_tls)?,
            Trust::Insecure => tls_connector_insecure(resume_tls)?,
        };
        Ok(Target {
            ws: resolve(&self.host, self.port).await?,
            server_name: self.host.clone(),
            admin: resolve(&self.admin_host, self.admin_port).await?,
            api_key,
            tls,
            signer: Arc::new(signer),
        })
    }
}

/// The admin listener of `--admin-url http://HOST:PORT` (the `verify` command has no other
/// flag that names a server).
pub async fn resolve_admin(url: &str) -> Result<SocketAddr, String> {
    let (host, port) = split_url(url, "http", None)?;
    resolve(&host, port).await
}

/// The first IPv4 address of `host` (the bot opens IPv4 sockets).
async fn resolve(host: &str, port: u16) -> Result<SocketAddr, String> {
    lookup_host((host, port))
        .await
        .map_err(|e| format!("{host}: {e}"))?
        .find(SocketAddr::is_ipv4)
        .ok_or_else(|| format!("{host} has no IPv4 address"))
}

/// A user id offset that no earlier attached run used: ids are `offset + base + n`, a server
/// that was played on before has rating rows for the ids of an earlier run, and the verifier
/// recomputes every rating from the default. Changes every second and fits the 2^53 ids the
/// tickets allow.
pub fn auto_user_offset(now_ms: u64) -> u64 {
    ((now_ms / 1_000).saturating_sub(1_700_000_000) % 80_000_000 + 1) * 100_000_000
}

/// Checks the server answers and nobody is playing on it, and returns the last `seq` of the
/// feed: the run verifies only games archived after it.
pub async fn preflight(api: &Api) -> Result<u64, String> {
    if !api.ready().await {
        return Err(format!(
            "the admin listener {} does not answer /readyz with 200 (is the tunnel up, is the server ready?)",
            api.admin
        ));
    }
    let live = api
        .live()
        .await
        .map_err(|e| format!("REST API: {e} (is the --api-key-file the server's key?)"))?;
    if live.games > 0 {
        return Err(format!(
            "{} games are live on the server: attach only to a node nobody else is playing on",
            live.games
        ));
    }
    api.feed_head().await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args() -> AttachArgs {
        AttachArgs {
            attach: "https://arena.example.org".to_owned(),
            admin_url: Some("http://127.0.0.1:19090".to_owned()),
            api_key_file: Some("api.key".into()),
            ticket_key_file: Some("ticket-signing.key".into()),
            kid: Some("portal-1".to_owned()),
            ca_cert: Some("ca.pem".into()),
            insecure_skip_verify: false,
        }
    }

    #[test]
    fn a_complete_set_of_flags_is_accepted() {
        let spec = AttachSpec::parse(&args()).unwrap();
        assert_eq!((spec.host.as_str(), spec.port), ("arena.example.org", 443));
        assert_eq!(
            (spec.admin_host.as_str(), spec.admin_port),
            ("127.0.0.1", 19_090)
        );
        assert_eq!(spec.trust, Trust::CaFile("ca.pem".into()));
        assert!(spec.info().tls_verified);
        let mut with_port = args();
        with_port.attach = "https://10.0.0.5:8443/".to_owned();
        with_port.ca_cert = None;
        with_port.insecure_skip_verify = true;
        let spec = AttachSpec::parse(&with_port).unwrap();
        assert_eq!((spec.host.as_str(), spec.port), ("10.0.0.5", 8_443));
        assert_eq!(spec.trust, Trust::Insecure);
        assert!(!spec.info().tls_verified);
    }

    #[test]
    fn every_missing_or_contradictory_flag_is_named() {
        let fails = |edit: &dyn Fn(&mut AttachArgs), needle: &str| {
            let mut a = args();
            edit(&mut a);
            let error = AttachSpec::parse(&a).unwrap_err();
            assert!(error.contains(needle), "{error:?} lacks {needle:?}");
        };
        fails(&|a| a.admin_url = None, "--admin-url");
        fails(&|a| a.api_key_file = None, "--api-key-file");
        fails(&|a| a.ticket_key_file = None, "--ticket-key-file");
        fails(&|a| a.kid = None, "--kid");
        fails(&|a| a.kid = Some(String::new()), "--kid");
        fails(&|a| a.ca_cert = None, "--ca-cert");
        fails(&|a| a.insecure_skip_verify = true, "exclude each other");
        fails(
            &|a| a.attach = "http://arena.example.org".to_owned(),
            "https://",
        );
        fails(
            &|a| a.attach = "arena.example.org:443".to_owned(),
            "https://",
        );
        fails(
            &|a| a.attach = "https://arena.example.org/ws".to_owned(),
            "nothing else",
        );
        fails(
            &|a| a.attach = "https://user@arena.example.org".to_owned(),
            "nothing else",
        );
        fails(
            &|a| a.attach = "https://arena.example.org:0".to_owned(),
            "not a port",
        );
        fails(
            &|a| a.attach = "https://arena.example.org:x".to_owned(),
            "not a port",
        );
        fails(&|a| a.attach = "https://[::1]:443".to_owned(), "IPv6");
        fails(
            &|a| a.admin_url = Some("https://127.0.0.1:9090".to_owned()),
            "http://",
        );
        fails(
            &|a| a.admin_url = Some("http://127.0.0.1".to_owned()),
            "needs a port",
        );
    }

    #[test]
    fn user_offsets_differ_between_seconds_and_stay_in_range() {
        let a = auto_user_offset(1_800_000_000_000);
        let b = auto_user_offset(1_800_000_001_000);
        assert_ne!(a, b);
        assert_eq!(a, auto_user_offset(1_800_000_000_999));
        let top = auto_user_offset(1_700_000_000_000 + 79_999_999 * 1_000);
        assert!(top + 40_000_000 + 100_000 < (1u64 << 53) - 1);
        assert_eq!(a % 100_000_000, 0);
    }
}
