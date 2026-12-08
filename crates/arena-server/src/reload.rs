//! SIGHUP: the certificate, the private key, the ticket keyring and the resume keys are read
//! and validated first and swapped together, so a bad file never leaves the process with a new
//! keyring and an old certificate (or the reverse). After they are installed, the one lobby
//! setting that may change while running, `lobby.same_network_rated`, is applied
//! ([`apply_lobby`]), then the seasons' `exclude` and `void` lists
//! (`season_task::Seasons::reload`, D-62); every other setting needs a restart.

use std::sync::atomic::Ordering::Relaxed;

use thiserror::Error;

use crate::auth::{Auth, AuthError};
use crate::config::Config;
use crate::lobby::LobbyStats;
use crate::tls::{TlsError, TlsState};

#[derive(Debug, Error)]
pub enum ReloadError {
    #[error("keyring or resume keys: {0}")]
    Auth(#[from] AuthError),
    #[error("certificate or key: {0}")]
    Tls(#[from] TlsError),
}

/// Reloads every key file named in `config`. Nothing is installed unless all of them are valid;
/// on an error the running keys and certificate are exactly what they were.
pub fn reload_keys(config: &Config, auth: &Auth, tls: &TlsState) -> Result<(), ReloadError> {
    let keys = Auth::prepare(&config.auth)?;
    let certificate = TlsState::prepare(
        &config.tls.cert_file,
        &config.tls.key_file,
        config.tls.session_tickets,
    )?;
    auth.install(keys);
    tls.install(certificate);
    Ok(())
}

/// Applies the reloadable lobby setting; the next pairing wave uses it. True when it changed.
pub fn apply_lobby(config: &Config, lobby: &LobbyStats) -> bool {
    let on = config.lobby.same_network_rated;
    lobby.same_network_rated.swap(on, Relaxed) != on
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;

    use super::*;
    use crate::auth::{Identity, Reject, Session, TicketSigner};
    use crate::config::KeyEntry;

    fn write_pair(dir: &Path, name: &str) {
        let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        std::fs::write(dir.join(format!("{name}.pem")), cert.cert.pem()).unwrap();
        std::fs::write(
            dir.join(format!("{name}.key")),
            cert.signing_key.serialize_pem(),
        )
        .unwrap();
    }

    fn session() -> Session {
        Session {
            identity: Identity {
                user: 1,
                name: "a".into(),
                rating_hint: 1500,
                device: None,
            },
            born_ms: 1_800_000_000_000,
        }
    }

    #[test]
    fn a_bad_certificate_leaves_the_keyring_alone_and_a_good_reload_swaps_both() {
        let dir = std::env::temp_dir().join(format!("arena-reload-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        write_pair(&dir, "a");
        std::fs::write(dir.join("resume.key"), "11".repeat(32)).unwrap();
        let (_, public) = TicketSigner::generate("p1").unwrap();
        let mut config = Config::default();
        config.tls.cert_file = dir.join("a.pem");
        config.tls.key_file = dir.join("a.key");
        config.auth.resume_key_file = dir.join("resume.key");
        config.auth.keys = vec![KeyEntry {
            kid: "p1".into(),
            public_key: public.iter().map(|b| format!("{b:02x}")).collect(),
        }];
        let now = 1_800_000_000_000;
        let auth = Auth::from_config(&config.auth, now - 600_000).unwrap();
        let tls = TlsState::from_files(&config.tls.cert_file, &config.tls.key_file, true).unwrap();
        let token = auth.issue_resume(&session(), now).unwrap().token;
        let running = tls.config();

        // The resume key changes on disk, the certificate file is broken: nothing is swapped.
        std::fs::write(dir.join("resume.key"), "22".repeat(32)).unwrap();
        std::fs::write(dir.join("a.pem"), "not a certificate").unwrap();
        assert!(matches!(
            reload_keys(&config, &auth, &tls),
            Err(ReloadError::Tls(_))
        ));
        assert!(
            auth.verify_resume(&token, now).is_ok(),
            "the old resume key still runs"
        );
        assert!(Arc::ptr_eq(&running, &tls.config()));

        // The reverse: a good certificate, a broken keyring file.
        write_pair(&dir, "a");
        std::fs::write(dir.join("resume.key"), "short").unwrap();
        assert!(matches!(
            reload_keys(&config, &auth, &tls),
            Err(ReloadError::Auth(_))
        ));
        assert!(
            Arc::ptr_eq(&running, &tls.config()),
            "the certificate stays"
        );
        assert!(auth.verify_resume(&token, now).is_ok());

        // Everything valid: both are swapped.
        std::fs::write(dir.join("resume.key"), "22".repeat(32)).unwrap();
        reload_keys(&config, &auth, &tls).unwrap();
        assert!(!Arc::ptr_eq(&running, &tls.config()));
        assert_eq!(auth.verify_resume(&token, now), Err(Reject::ResumeMac));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_reload_switches_the_same_network_rule_for_the_next_wave() {
        let stats = LobbyStats::default();
        let mut config = Config::default();
        assert!(
            apply_lobby(&config, &stats),
            "default on, the gauge was off"
        );
        assert!(stats.same_network_rated.load(Relaxed));
        assert!(!apply_lobby(&config, &stats), "unchanged");
        config.lobby.same_network_rated = false;
        assert!(apply_lobby(&config, &stats));
        assert!(!stats.same_network_rated.load(Relaxed));
    }
}
