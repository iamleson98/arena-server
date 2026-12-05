//! The open-file limit against the socket cap (`docs/ARCHITECTURE.md` §9). Every socket is a
//! file descriptor, so a `max_sockets` above the limit would turn the first busy minute into
//! `accept` errors (EMFILE) instead of a clean refusal. The binary checks it at start.
//!
//! No `unsafe` and no extra crate: the soft limit is read from `/proc/self/limits` on Linux;
//! elsewhere it is not checked (development machines).

/// Descriptors kept free beyond two per socket: listeners, the journal and database files, logs,
/// the epoll instance and the signal handlers.
pub const MARGIN: u64 = 512;

/// Descriptors the process wants for `max_sockets`: two per socket (the socket itself, and
/// headroom for accepted connections not yet counted and for closes still in flight) plus
/// [`MARGIN`].
pub fn required(max_sockets: usize) -> u64 {
    (max_sockets as u64)
        .saturating_mul(2)
        .saturating_add(MARGIN)
}

/// The soft `Max open files` of the text of `/proc/self/limits`; `u64::MAX` for `unlimited`.
pub fn parse_soft_nofile(text: &str) -> Option<u64> {
    let line = text
        .lines()
        .find(|line| line.starts_with("Max open files"))?;
    // "Max open files            1024                 1048576              files"
    let soft = line.split_whitespace().nth(3)?;
    if soft == "unlimited" {
        Some(u64::MAX)
    } else {
        soft.parse().ok()
    }
}

/// The soft open-file limit of this process; `None` where it cannot be read.
pub fn soft_nofile() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/self/limits")
            .ok()
            .and_then(|text| parse_soft_nofile(&text))
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// The result of comparing the limit with what `max_sockets` needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FdCheck {
    Enough,
    TooLow {
        limit: u64,
        required: u64,
    },
    /// The limit cannot be read here; nothing was checked.
    Unknown,
}

pub fn check(max_sockets: usize, limit: Option<u64>) -> FdCheck {
    let required = required(max_sockets);
    match limit {
        None => FdCheck::Unknown,
        Some(limit) if limit >= required => FdCheck::Enough,
        Some(limit) => FdCheck::TooLow { limit, required },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
Limit                     Soft Limit           Hard Limit           Units
Max cpu time              unlimited            unlimited            seconds
Max open files            1024                 524288               files
Max locked memory         8388608              8388608              bytes
";

    #[test]
    fn parses_the_soft_limit_of_proc_self_limits() {
        assert_eq!(parse_soft_nofile(SAMPLE), Some(1024));
        let unlimited = SAMPLE.replace(
            "1024                 524288",
            "unlimited            unlimited",
        );
        assert_eq!(parse_soft_nofile(&unlimited), Some(u64::MAX));
        assert_eq!(parse_soft_nofile("nothing useful"), None);
        assert_eq!(
            parse_soft_nofile("Max open files   lots   lots   files"),
            None
        );
    }

    #[test]
    fn the_requirement_is_two_per_socket_plus_a_margin() {
        assert_eq!(required(12_000), 24_000 + MARGIN);
        assert_eq!(check(12_000, Some(1_048_576)), FdCheck::Enough);
        assert_eq!(check(12_000, Some(24_512)), FdCheck::Enough);
        assert_eq!(
            check(12_000, Some(1024)),
            FdCheck::TooLow {
                limit: 1024,
                required: 24_512
            }
        );
        assert_eq!(check(12_000, None), FdCheck::Unknown);
        assert_eq!(required(usize::MAX), u64::MAX, "no overflow");
    }
}
