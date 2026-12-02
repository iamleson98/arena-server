use std::sync::Arc;

use rcgen::generate_simple_self_signed;
use rustls::ServerConfig;
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::NoServerSessionStorage;
use tokio_rustls::TlsAcceptor;

/// In-process TLS acceptor with a fresh self-signed ECDSA P-256 certificate (rcgen's default key
/// type), TLS 1.2 and 1.3, ALPN `http/1.1`. Session resumption is off so every handshake is full.
pub fn acceptor(no_pq: bool) -> TlsAcceptor {
    let certified = generate_simple_self_signed(vec!["localhost".to_owned()])
        .expect("generate self-signed certificate");
    let chain = vec![certified.cert.der().clone()];
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
        certified.signing_key.serialize_der(),
    ));
    let mut config = ServerConfig::builder_with_provider(ws_mem::provider(no_pq))
        .with_safe_default_protocol_versions()
        .expect("protocol versions")
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .expect("server certificate");
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config.session_storage = Arc::new(NoServerSessionStorage {});
    config.send_tls13_tickets = 0;
    TlsAcceptor::from(Arc::new(config))
}
