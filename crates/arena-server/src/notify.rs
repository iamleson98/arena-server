//! systemd readiness (`Type=notify`): `READY=1` once recovery is complete and the server accepts
//! connections, `STOPPING=1` when the orderly stop begins. A datagram to `$NOTIFY_SOCKET`,
//! written with the standard library (no `libsystemd`, no `unsafe`). Without the variable (a
//! development run, `Type=simple`) every call does nothing.

use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixDatagram;
use std::path::Path;

/// The server is up: recovery is complete and the listeners are open.
pub fn ready() {
    notify("READY=1");
}

/// The orderly stop has begun.
pub fn stopping() {
    notify("STOPPING=1");
}

fn notify(state: &str) {
    let Some(path) = std::env::var_os("NOTIFY_SOCKET") else {
        return;
    };
    if let Err(error) = send(&path, state) {
        tracing::warn!(%error, state, "could not notify the service manager");
    }
}

/// Sends `state` to the socket `path` (`@name` is an abstract socket on Linux).
fn send(path: &OsStr, state: &str) -> io::Result<()> {
    let socket = UnixDatagram::unbound()?;
    #[cfg(target_os = "linux")]
    if path.as_bytes().first() == Some(&b'@') {
        use std::os::linux::net::SocketAddrExt;
        let addr = std::os::unix::net::SocketAddr::from_abstract_name(&path.as_bytes()[1..])?;
        socket.send_to_addr(state.as_bytes(), &addr)?;
        return Ok(());
    }
    if path.as_bytes().first() == Some(&b'@') {
        return Err(io::Error::other("abstract sockets need Linux"));
    }
    socket.send_to(state.as_bytes(), Path::new(path))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_state_arrives_as_one_datagram() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notify");
        let server = UnixDatagram::bind(&path).unwrap();
        send(path.as_os_str(), "READY=1").unwrap();
        let mut buf = [0u8; 32];
        let n = server.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n], b"READY=1");
    }

    #[test]
    fn a_missing_socket_is_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        assert!(send(dir.path().join("none").as_os_str(), "READY=1").is_err());
    }
}
