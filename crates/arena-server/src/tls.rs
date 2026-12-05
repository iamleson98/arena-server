//! In-process TLS (`docs/ARCHITECTURE.md` §3, D-02): rustls with the aws-lc-rs provider, TLS 1.2
//! and 1.3, ALPN `http/1.1` only. The certificate (ECDSA P-256 recommended) and key come from
//! PEM files and are swapped on SIGHUP: connections already established keep the old
//! configuration, new ones get the new one, and a failed reload keeps the old one.
//!
//! Session resumption is stateless (rustls' rotating ticket key, never persisted, so a restart
//! forgets every ticket); the server keeps no per-session state.

use std::path::Path;
use std::sync::Arc;

use arc_swap::ArcSwap;
use rustls::ServerConfig;
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::NoServerSessionStorage;
use thiserror::Error;
use tokio_rustls::TlsAcceptor;

#[derive(Debug, Error)]
pub enum TlsError {
    #[error("cannot read certificate {path}: {why}")]
    Cert { path: String, why: String },
    #[error("cannot read private key {path}: {why}")]
    Key { path: String, why: String },
    #[error("TLS configuration refused: {0}")]
    Config(String),
}

/// A rustls server configuration from a certificate chain and key.
pub fn server_config(
    chain: Vec<CertificateDer<'static>>,
    key: PrivateKeyDer<'static>,
    session_tickets: bool,
) -> Result<ServerConfig, TlsError> {
    let config_err = |e: rustls::Error| TlsError::Config(e.to_string());
    let provider = Arc::new(aws_lc_rs::default_provider());
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(config_err)?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(config_err)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config.session_storage = Arc::new(NoServerSessionStorage {});
    if session_tickets {
        config.ticketer = aws_lc_rs::Ticketer::new().map_err(config_err)?;
    } else {
        config.send_tls13_tickets = 0;
    }
    Ok(config)
}

fn from_files(cert: &Path, key: &Path, session_tickets: bool) -> Result<ServerConfig, TlsError> {
    let chain = CertificateDer::pem_file_iter(cert)
        .and_then(|certs| certs.collect::<Result<Vec<_>, _>>())
        .map_err(|e| TlsError::Cert {
            path: cert.display().to_string(),
            why: e.to_string(),
        })?;
    if chain.is_empty() {
        return Err(TlsError::Cert {
            path: cert.display().to_string(),
            why: "no certificate in the file".to_owned(),
        });
    }
    let key = PrivateKeyDer::from_pem_file(key).map_err(|e| TlsError::Key {
        path: key.display().to_string(),
        why: e.to_string(),
    })?;
    server_config(chain, key, session_tickets)
}

/// The TLS configuration new connections use; replaceable at runtime.
pub struct TlsState {
    config: ArcSwap<ServerConfig>,
}

impl TlsState {
    pub fn new(config: ServerConfig) -> Self {
        Self {
            config: ArcSwap::from_pointee(config),
        }
    }

    pub fn from_files(cert: &Path, key: &Path, session_tickets: bool) -> Result<Self, TlsError> {
        Ok(Self::new(from_files(cert, key, session_tickets)?))
    }

    /// Reads and validates the files without using them: the first half of a reload, so a
    /// caller can validate everything it reloads before it swaps any of it ([`TlsState::install`]).
    pub fn prepare(
        cert: &Path,
        key: &Path,
        session_tickets: bool,
    ) -> Result<ServerConfig, TlsError> {
        from_files(cert, key, session_tickets)
    }

    /// New connections use `config` from now on; established ones keep theirs. Cannot fail.
    pub fn install(&self, config: ServerConfig) {
        self.config.store(Arc::new(config));
    }

    /// Re-reads the files. On error the old configuration stays.
    pub fn reload(&self, cert: &Path, key: &Path, session_tickets: bool) -> Result<(), TlsError> {
        self.install(Self::prepare(cert, key, session_tickets)?);
        Ok(())
    }

    /// The configuration new connections get.
    pub fn config(&self) -> Arc<ServerConfig> {
        self.config.load_full()
    }

    /// An acceptor for the current configuration.
    pub fn acceptor(&self) -> TlsAcceptor {
        TlsAcceptor::from(self.config())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_pair(dir: &Path, name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let cert_path = dir.join(format!("{name}.pem"));
        let key_path = dir.join(format!("{name}.key"));
        std::fs::write(&cert_path, cert.cert.pem()).unwrap();
        std::fs::write(&key_path, cert.signing_key.serialize_pem()).unwrap();
        (cert_path, key_path)
    }

    #[test]
    fn loads_reloads_and_keeps_the_old_config_on_failure() {
        let dir = std::env::temp_dir().join(format!("arena-tls-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (cert, key) = write_pair(&dir, "a");
        let state = TlsState::from_files(&cert, &key, true).unwrap();
        let before = state.config.load_full();
        assert_eq!(before.alpn_protocols, vec![b"http/1.1".to_vec()]);

        let (cert2, key2) = write_pair(&dir, "b");
        state.reload(&cert2, &key2, true).unwrap();
        assert!(!Arc::ptr_eq(&before, &state.config.load_full()));

        let current = state.config.load_full();
        std::fs::write(&cert2, "not a certificate").unwrap();
        assert!(matches!(
            state.reload(&cert2, &key2, true),
            Err(TlsError::Cert { .. })
        ));
        assert!(Arc::ptr_eq(&current, &state.config.load_full()));
        let _ = state.acceptor();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_or_mismatched_files_are_errors_without_key_material() {
        let dir = std::env::temp_dir().join(format!("arena-tls-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (cert, key) = write_pair(&dir, "a");
        let (_, other_key) = write_pair(&dir, "b");
        assert!(matches!(
            TlsState::from_files(&dir.join("nope.pem"), &key, true),
            Err(TlsError::Cert { .. })
        ));
        assert!(matches!(
            TlsState::from_files(&cert, &dir.join("nope.key"), true),
            Err(TlsError::Key { .. })
        ));
        assert!(matches!(
            TlsState::from_files(&cert, &other_key, true),
            Err(TlsError::Config(_))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn tickets_can_be_turned_off() {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let chain = vec![cert.cert.der().clone()];
        let key = PrivateKeyDer::try_from(cert.signing_key.serialize_der()).unwrap();
        let config = server_config(chain, key, false).unwrap();
        assert_eq!(config.send_tls13_tickets, 0);
    }
}
