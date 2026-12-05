//! The spectator viewer (D-55): static files under `crates/arena-server/viewer/`, built into the
//! binary. `GET|HEAD /`, `/assets/{file}` and `/i18n/{file}`, each with a strong `ETag` (SHA-256 of
//! the content, computed once when the router is built), `If-None-Match` -> 304, and the security
//! headers on every response, the 404s included.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use sha2::{Digest, Sha256};

const HTML: &str = "text/html; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const SVG: &str = "image/svg+xml";
const JSON: &str = "application/json";

/// The page itself: always revalidated, so a release is picked up on the next load.
const CACHE_PAGE: &str = "no-cache";
/// Scripts, styles, pieces and strings: file names are not versioned, so an hour, then the ETag.
const CACHE_ASSET: &str = "public, max-age=3600";

struct File {
    /// Served path.
    path: &'static str,
    body: &'static [u8],
    content_type: &'static str,
    cache: &'static str,
}

macro_rules! asset {
    ($path:literal, $type:expr, $cache:expr) => {
        File {
            path: $path,
            body: include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/viewer", $path)),
            content_type: $type,
            cache: $cache,
        }
    };
}

/// Every served file. `index.html` is served at `/`.
const FILES: &[File] = &[
    File {
        path: "/",
        body: include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/viewer/index.html")),
        content_type: HTML,
        cache: CACHE_PAGE,
    },
    asset!("/assets/api.js", JS, CACHE_ASSET),
    asset!("/assets/app.js", JS, CACHE_ASSET),
    asset!("/assets/board.js", JS, CACHE_ASSET),
    asset!("/assets/chess.js", JS, CACHE_ASSET),
    asset!("/assets/dom.js", JS, CACHE_ASSET),
    asset!("/assets/game.js", JS, CACHE_ASSET),
    asset!("/assets/i18n.js", JS, CACHE_ASSET),
    asset!("/assets/socket.js", JS, CACHE_ASSET),
    asset!("/assets/time.js", JS, CACHE_ASSET),
    asset!("/assets/views.js", JS, CACHE_ASSET),
    asset!("/assets/style.css", CSS, CACHE_ASSET),
    asset!("/assets/pieces.svg", SVG, CACHE_ASSET),
    asset!("/i18n/en.json", JSON, CACHE_ASSET),
    asset!("/i18n/vi.json", JSON, CACHE_ASSET),
];

/// `frame_ancestors` would break out of the CSP or the header.
#[derive(Debug, thiserror::Error)]
#[error("spectate.frame_ancestors must be non-empty printable ASCII without ';' or ',': {0:?}")]
pub struct BadFrameAncestors(String);

struct Served {
    file: &'static File,
    etag: HeaderValue,
}

struct Viewer {
    files: HashMap<&'static str, Served>,
    csp: HeaderValue,
}

/// The CSP of every viewer response (D-55); `frame_ancestors` is `spectate.frame_ancestors`.
pub fn content_security_policy(frame_ancestors: &str) -> Result<HeaderValue, BadFrameAncestors> {
    let value = frame_ancestors.trim();
    let printable = value.bytes().all(|b| b == b' ' || b.is_ascii_graphic());
    if value.is_empty() || !printable || value.contains([';', ',']) {
        return Err(BadFrameAncestors(frame_ancestors.to_owned()));
    }
    let csp = format!(
        "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; \
         img-src 'self' data:; base-uri 'none'; form-action 'none'; object-src 'none'; \
         frame-ancestors {value}"
    );
    HeaderValue::from_str(&csp).map_err(|_| BadFrameAncestors(frame_ancestors.to_owned()))
}

fn etag(body: &[u8]) -> HeaderValue {
    let digest = Sha256::digest(body);
    let mut tag = String::with_capacity(34);
    tag.push('"');
    for byte in &digest[..16] {
        tag.push_str(&format!("{byte:02x}"));
    }
    tag.push('"');
    HeaderValue::from_str(&tag).expect("hex is a valid header value")
}

/// The viewer routes, to be merged into the public listener's router.
pub fn router(frame_ancestors: &str) -> Result<Router, BadFrameAncestors> {
    let csp = content_security_policy(frame_ancestors)?;
    let files = FILES
        .iter()
        .map(|file| {
            (
                file.path,
                Served {
                    file,
                    etag: etag(file.body),
                },
            )
        })
        .collect();
    let viewer = Arc::new(Viewer { files, csp });
    Ok(Router::new()
        .route("/", get(index))
        .route("/assets/{file}", get(asset))
        .route("/i18n/{file}", get(strings))
        .with_state(viewer))
}

async fn index(State(viewer): State<Arc<Viewer>>, headers: HeaderMap) -> Response {
    respond(&viewer, "/", &headers)
}

async fn asset(
    State(viewer): State<Arc<Viewer>>,
    Path(file): Path<String>,
    headers: HeaderMap,
) -> Response {
    respond(&viewer, &format!("/assets/{file}"), &headers)
}

async fn strings(
    State(viewer): State<Arc<Viewer>>,
    Path(file): Path<String>,
    headers: HeaderMap,
) -> Response {
    respond(&viewer, &format!("/i18n/{file}"), &headers)
}

/// `If-None-Match` matches `etag` (weak comparison, as RFC 9110 asks for this header).
fn not_modified(headers: &HeaderMap, etag: &HeaderValue) -> bool {
    let Some(tag) = etag.to_str().ok() else {
        return false;
    };
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| candidate == "*" || candidate.trim_start_matches("W/") == tag)
}

fn respond(viewer: &Viewer, path: &str, headers: &HeaderMap) -> Response {
    let mut response = match viewer.files.get(path) {
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
        Some(served) => {
            let file = served.file;
            let mut response = if not_modified(headers, &served.etag) {
                StatusCode::NOT_MODIFIED.into_response()
            } else {
                let mut ok = Response::new(Body::from(file.body));
                ok.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static(file.content_type),
                );
                ok.headers_mut()
                    .insert(header::CONTENT_LENGTH, HeaderValue::from(file.body.len()));
                ok
            };
            let out = response.headers_mut();
            out.insert(header::ETAG, served.etag.clone());
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static(file.cache));
            response
        }
    };
    let out = response.headers_mut();
    out.insert(header::CONTENT_SECURITY_POLICY, viewer.csp.clone());
    out.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    out.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    struct Reply {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl Reply {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        }
    }

    async fn start(frame_ancestors: &str) -> std::net::SocketAddr {
        let app = router(frame_ancestors).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        addr
    }

    async fn request(addr: std::net::SocketAddr, method: &str, path: &str, extra: &str) -> Reply {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let head =
            format!("{method} {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n{extra}\r\n");
        stream.write_all(head.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8(raw[..split].to_vec()).unwrap();
        let mut lines = head.split("\r\n");
        let status = lines
            .next()
            .unwrap()
            .split(' ')
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let headers = lines
            .map(|line| {
                let (k, v) = line.split_once(':').unwrap();
                (k.trim().to_owned(), v.trim().to_owned())
            })
            .collect();
        Reply {
            status,
            headers,
            body: raw[split + 4..].to_vec(),
        }
    }

    fn assert_security_headers(reply: &Reply, frame_ancestors: &str) {
        let csp = reply.header("content-security-policy").unwrap();
        assert!(csp.contains("default-src 'self'"), "{csp}");
        assert!(csp.contains("script-src 'self';"), "{csp}");
        assert!(csp.contains("style-src 'self';"), "{csp}");
        assert!(csp.contains("connect-src 'self';"), "{csp}");
        assert!(csp.contains("img-src 'self' data:;"), "{csp}");
        assert!(
            csp.ends_with(&format!("frame-ancestors {frame_ancestors}")),
            "{csp}"
        );
        assert!(!csp.contains("unsafe"), "{csp}");
        assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(reply.header("referrer-policy"), Some("no-referrer"));
    }

    #[tokio::test]
    async fn viewer_serves_every_file_with_type_cache_etag_and_security_headers() {
        let ancestors = "'self' https://portal.example";
        let addr = start(ancestors).await;
        for file in FILES {
            let reply = request(addr, "GET", file.path, "").await;
            assert_eq!(reply.status, 200, "{}", file.path);
            assert_eq!(
                reply.header("content-type"),
                Some(file.content_type),
                "{}",
                file.path
            );
            assert_eq!(
                reply.header("cache-control"),
                Some(file.cache),
                "{}",
                file.path
            );
            assert_eq!(reply.body, file.body, "{}", file.path);
            let tag = reply.header("etag").unwrap();
            assert_eq!(tag, etag(file.body).to_str().unwrap());
            assert!(
                tag.starts_with('"') && !tag.starts_with("W/"),
                "strong: {tag}"
            );
            assert_security_headers(&reply, ancestors);

            let head = request(addr, "HEAD", file.path, "").await;
            assert_eq!(head.status, 200, "HEAD {}", file.path);
            assert!(head.body.is_empty(), "HEAD {}", file.path);
            assert_eq!(head.header("etag"), Some(tag));
            assert_eq!(
                head.header("content-length"),
                Some(file.body.len().to_string().as_str())
            );
        }
        assert_eq!(
            request(addr, "GET", "/", "").await.header("cache-control"),
            Some("no-cache")
        );
    }

    #[tokio::test]
    async fn viewer_answers_304_to_a_matching_if_none_match() {
        let addr = start("'self'").await;
        let first = request(addr, "GET", "/assets/app.js", "").await;
        let tag = first.header("etag").unwrap().to_owned();

        for value in [
            tag.clone(),
            format!("W/{tag}"),
            format!("\"x\", {tag}"),
            "*".to_owned(),
        ] {
            let reply = request(
                addr,
                "GET",
                "/assets/app.js",
                &format!("If-None-Match: {value}\r\n"),
            )
            .await;
            assert_eq!(reply.status, 304, "{value}");
            assert!(reply.body.is_empty());
            assert_eq!(reply.header("etag"), Some(tag.as_str()));
            assert!(reply.header("cache-control").is_some());
            assert_security_headers(&reply, "'self'");
        }

        let stale = request(addr, "GET", "/assets/app.js", "If-None-Match: \"0000\"\r\n").await;
        assert_eq!(stale.status, 200);
        assert!(!stale.body.is_empty());
        let other = request(
            addr,
            "GET",
            "/assets/chess.js",
            &format!("If-None-Match: {tag}\r\n"),
        )
        .await;
        assert_eq!(other.status, 200, "the tag of another file does not match");
    }

    #[tokio::test]
    async fn viewer_unknown_files_are_404_with_security_headers() {
        let addr = start("'self'").await;
        for path in [
            "/assets/nope.js",
            "/assets/..%2Findex.html",
            "/i18n/fr.json",
            "/assets/",
            "/index.html",
        ] {
            let reply = request(addr, "GET", path, "").await;
            assert_eq!(reply.status, 404, "{path}");
            if path != "/index.html" && path != "/assets/" {
                assert_security_headers(&reply, "'self'");
                assert!(reply.header("etag").is_none());
            }
        }
    }

    #[test]
    fn viewer_refuses_frame_ancestors_that_escape_the_policy() {
        for bad in [
            "",
            "  ",
            "'self'; script-src *",
            "a, b",
            "'self'\r\nX: y",
            "é",
        ] {
            assert!(router(bad).is_err(), "{bad:?}");
        }
        assert!(content_security_policy("'none'").is_ok());
        assert!(content_security_policy("'self' https://a.example https://b.example").is_ok());
    }

    fn viewer_dir() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("viewer")
    }

    fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else {
                out.push(path);
            }
        }
    }

    #[test]
    fn viewer_embeds_every_shipped_file() {
        let root = viewer_dir();
        let mut found = Vec::new();
        walk(&root, &mut found);
        let shipped: BTreeSet<String> = found
            .iter()
            .map(|p| format!("/{}", p.strip_prefix(&root).unwrap().to_str().unwrap()))
            .filter(|p| !p.starts_with("/tests/"))
            .map(|p| {
                if p == "/index.html" {
                    "/".to_owned()
                } else {
                    p
                }
            })
            .collect();
        let embedded: BTreeSet<String> = FILES.iter().map(|f| f.path.to_owned()).collect();
        assert_eq!(shipped, embedded);
    }

    fn keys(lang: &str) -> serde_json::Map<String, serde_json::Value> {
        let path = format!("/i18n/{lang}.json");
        let file = FILES.iter().find(|f| f.path == path).unwrap();
        match serde_json::from_slice(file.body).unwrap() {
            serde_json::Value::Object(map) => map,
            other => panic!("{path} is not an object: {other}"),
        }
    }

    #[test]
    fn viewer_i18n_vi_and_en_have_the_same_non_empty_keys() {
        let vi = keys("vi");
        let en = keys("en");
        let vi_keys: BTreeSet<&String> = vi.keys().collect();
        let en_keys: BTreeSet<&String> = en.keys().collect();
        assert_eq!(vi_keys, en_keys, "key sets differ");
        for (lang, map) in [("vi", &vi), ("en", &en)] {
            for (key, value) in map {
                let text = value
                    .as_str()
                    .unwrap_or_else(|| panic!("{lang} {key} is not a string"));
                assert!(!text.trim().is_empty(), "{lang} {key} is empty");
            }
        }
        // Same placeholders in both languages.
        let placeholders = |s: &str| -> BTreeSet<String> {
            s.split('{')
                .skip(1)
                .filter_map(|part| part.split_once('}').map(|(name, _)| name.to_owned()))
                .collect()
        };
        for key in vi.keys() {
            assert_eq!(
                placeholders(vi[key].as_str().unwrap()),
                placeholders(en[key].as_str().unwrap()),
                "placeholders of {key}"
            );
        }
    }

    #[test]
    fn viewer_has_no_inline_script_or_style() {
        for file in FILES {
            let text = std::str::from_utf8(file.body).unwrap();
            let lower = text.to_ascii_lowercase();
            if file.content_type == HTML || file.content_type == SVG {
                assert!(!lower.contains("style="), "{}: style attribute", file.path);
                assert!(!lower.contains("<style"), "{}: style element", file.path);
                for (at, _) in lower.match_indices("<script") {
                    let rest = &lower[at..];
                    let open_end = rest.find('>').unwrap();
                    assert!(
                        rest[..open_end].contains(" src="),
                        "{}: inline script",
                        file.path
                    );
                    let body_end = rest.find("</script>").unwrap();
                    assert!(
                        rest[open_end + 1..body_end].trim().is_empty(),
                        "{}: script body",
                        file.path
                    );
                }
                let handler = lower.match_indices(" on").any(|(at, _)| {
                    let name: String = lower[at + 3..]
                        .chars()
                        .take_while(char::is_ascii_lowercase)
                        .collect();
                    !name.is_empty() && lower[at + 3 + name.len()..].trim_start().starts_with('=')
                });
                assert!(!handler, "{}: inline event handler", file.path);
            }
            if file.content_type == JS {
                for banned in [
                    "innerhtml",
                    "outerhtml",
                    "insertadjacenthtml",
                    "eval(",
                    "new function",
                ] {
                    assert!(!lower.contains(banned), "{}: {banned}", file.path);
                }
            }
        }
    }
}
