//! The wire: TLS WebSocket connections to the server and a small HTTP client for the admin
//! listener.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use arena_server::auth::{TicketSigner, TicketSpec};
use arena_server::conn::unix_ms;
use futures_util::StreamExt;
use rustls::client::Resumption;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::aws_lc_rs;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpSocket, TcpStream};
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{WebSocketStream, client_async_with_config};

use crate::frames::{self, Frame, Hello};
use crate::ledger::bot_name;

pub type Ws = WebSocketStream<TlsStream<TcpStream>>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(8);

/// Everything needed to reach one server and sign in to it.
#[derive(Clone)]
pub struct Target {
    pub ws: SocketAddr,
    /// The host name the certificate must match (SNI and the `Host` of the upgrade).
    pub server_name: String,
    pub admin: SocketAddr,
    pub api_key: String,
    pub tls: TlsConnector,
    pub signer: Arc<TicketSigner>,
}

fn client_config(roots: RootCertStore, resume: bool) -> Result<ClientConfig, String> {
    let mut config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    if !resume {
        config.resumption = Resumption::disabled();
    }
    Ok(config)
}

/// Trusts exactly `cert` (a server that presents it).
pub fn tls_connector(cert: &CertificateDer<'static>, resume: bool) -> Result<TlsConnector, String> {
    let mut roots = RootCertStore::empty();
    roots.add(cert.clone()).map_err(|e| e.to_string())?;
    Ok(TlsConnector::from(Arc::new(client_config(roots, resume)?)))
}

/// Trusts the certificates of a PEM file: the server's own certificate, or a CA bundle such as
/// `/etc/ssl/certs/ca-certificates.crt` for a publicly issued one.
pub fn tls_connector_ca_file(path: &Path, resume: bool) -> Result<TlsConnector, String> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(path)
        .map_err(|e| format!("{}: {e}", path.display()))?
        .collect::<Result<_, _>>()
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let mut roots = RootCertStore::empty();
    let (added, _) = roots.add_parsable_certificates(certs);
    if added == 0 {
        return Err(format!("{}: no usable certificate", path.display()));
    }
    Ok(TlsConnector::from(Arc::new(client_config(roots, resume)?)))
}

/// Accepts any certificate. For a self-signed test node only: the connection is encrypted but
/// not authenticated, so anyone on the path can read and change it.
#[derive(Debug)]
struct AcceptAnyCertificate(Arc<rustls::crypto::CryptoProvider>);

impl ServerCertVerifier for AcceptAnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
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
        rustls::crypto::verify_tls13_signature(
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

/// A connector that does not check the server's certificate (`--insecure-skip-verify`).
pub fn tls_connector_insecure(resume: bool) -> Result<TlsConnector, String> {
    let provider = Arc::new(aws_lc_rs::default_provider());
    let mut config = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AcceptAnyCertificate(provider)))
        .with_no_client_auth();
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    if !resume {
        config.resumption = Resumption::disabled();
    }
    Ok(TlsConnector::from(Arc::new(config)))
}

impl Target {
    /// A signed ticket for `user`, valid for 30 s.
    pub fn ticket(&self, user: u64) -> String {
        self.signer
            .sign(&TicketSpec::new(user, &bot_name(user), unix_ms()))
    }

    /// The auth frame with a fresh ticket.
    pub fn auth_ticket(&self, user: u64) -> String {
        frames::auth_ticket(&self.ticket(user))
    }
}

/// TCP connect, TLS handshake and WebSocket upgrade. `rcvbuf` shrinks the socket's receive
/// buffer (slow readers: the server's queue only fills when the kernel's cannot absorb it).
pub async fn open(target: &Target, rcvbuf: Option<u32>) -> Result<Ws, String> {
    open_at(target, "/ws", rcvbuf).await.map_err(|e| match e {
        OpenError::Status(code) => format!("upgrade refused with HTTP {code}"),
        OpenError::Other(text) => text,
    })
}

/// Why a WebSocket could not be opened.
#[derive(Debug)]
pub enum OpenError {
    /// The server answered the upgrade with this HTTP status (a refused guest: 503).
    Status(u16),
    Other(String),
}

async fn tls(target: &Target, rcvbuf: Option<u32>) -> Result<TlsStream<TcpStream>, String> {
    let socket = TcpSocket::new_v4().map_err(|e| e.to_string())?;
    if let Some(bytes) = rcvbuf {
        socket
            .set_recv_buffer_size(bytes)
            .map_err(|e| e.to_string())?;
    }
    let tcp = socket.connect(target.ws).await.map_err(|e| e.to_string())?;
    tcp.set_nodelay(true).map_err(|e| e.to_string())?;
    target
        .tls
        .connect(
            ServerName::try_from(target.server_name.clone()).map_err(|e| e.to_string())?,
            tcp,
        )
        .await
        .map_err(|e| e.to_string())
}

/// [`open`] on any path of the TLS listener (`/watch` for a guest).
pub async fn open_at(target: &Target, path: &str, rcvbuf: Option<u32>) -> Result<Ws, OpenError> {
    let attempt = async {
        let tls = tls(target, rcvbuf).await.map_err(OpenError::Other)?;
        let request = format!("wss://{}:{}{path}", target.server_name, target.ws.port())
            .into_client_request()
            .map_err(|e| OpenError::Other(e.to_string()))?;
        let config = WebSocketConfig::default()
            .read_buffer_size(4 * 1024)
            .write_buffer_size(0);
        match client_async_with_config(request, tls, Some(config)).await {
            Ok((ws, _)) => Ok(ws),
            Err(WsError::Http(response)) => Err(OpenError::Status(response.status().as_u16())),
            Err(e) => Err(OpenError::Other(e.to_string())),
        }
    };
    timeout(CONNECT_TIMEOUT, attempt)
        .await
        .map_err(|_| OpenError::Other("connect timed out".to_owned()))?
}

#[derive(Debug)]
pub enum LoginError {
    /// The server closed the socket, with this code when it sent one.
    Closed(Option<u16>),
    Io(String),
    Timeout,
}

/// Sends the auth frame and waits for `hello`.
pub async fn login(ws: &mut Ws, auth_frame: String) -> Result<Hello, LoginError> {
    use futures_util::SinkExt;
    ws.send(Message::text(auth_frame))
        .await
        .map_err(|e| LoginError::Io(e.to_string()))?;
    let wait = async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(Frame::Hello(hello)) = serde_json::from_str::<Frame>(&text) {
                        return Ok(hello);
                    }
                }
                Some(Ok(Message::Close(frame))) => {
                    return Err(LoginError::Closed(frame.map(|f| u16::from(f.code))));
                }
                Some(Ok(_)) => {}
                Some(Err(e)) => return Err(LoginError::Io(e.to_string())),
                None => return Err(LoginError::Closed(None)),
            }
        }
    };
    timeout(LOGIN_TIMEOUT, wait)
        .await
        .map_err(|_| LoginError::Timeout)?
}

/// One HTTP/1.1 request on a fresh connection: the status and the body.
pub async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    key: Option<&str>,
) -> Result<(u16, String), String> {
    let exchange = async {
        let stream = TcpStream::connect(addr).await.map_err(|e| e.to_string())?;
        request(stream, method, path, key).await
    };
    timeout(Duration::from_secs(20), exchange)
        .await
        .map_err(|_| "HTTP request timed out".to_owned())?
}

/// One HTTPS GET on the public (TLS) listener, on a fresh connection: the status and the body.
pub async fn https_get(target: &Target, path: &str) -> Result<(u16, String), String> {
    let exchange = async {
        let stream = tls(target, None).await?;
        request(stream, "GET", path, None).await
    };
    timeout(Duration::from_secs(20), exchange)
        .await
        .map_err(|_| "HTTPS request timed out".to_owned())?
}

async fn request<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    method: &str,
    path: &str,
    key: Option<&str>,
) -> Result<(u16, String), String> {
    let auth = key
        .map(|k| format!("Authorization: Bearer {k}\r\n"))
        .unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: arena\r\n{auth}Content-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    // A TLS peer may close without `close_notify` once the body is complete.
    if let Err(error) = stream.read_to_end(&mut raw).await
        && raw.is_empty()
    {
        return Err(error.to_string());
    }
    let text = String::from_utf8(raw).map_err(|e| e.to_string())?;
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "incomplete HTTP response".to_owned())?;
    let status = head
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "unreadable HTTP status".to_owned())?;
    Ok((status, body.to_owned()))
}
