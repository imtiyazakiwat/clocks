//! Shared HTTP clients.
//!
//! One client per kind of call, built once: each `reqwest::Client::new()` has
//! its own connection pool, so a new client per request repeats the TLS
//! handshake every time. Every request also gets timeouts, so a stalled server
//! ends in an error instead of a spinner that never stops.
use once_cell::sync::Lazy;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Whole-request limit for normal calls (config, license, uploads).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// For streamed answers: no total limit (long answers are fine), but no data
/// for this long means the connection is stalled.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn build(builder: reqwest::ClientBuilder) -> reqwest::Client {
    builder
        .connect_timeout(CONNECT_TIMEOUT)
        .pool_idle_timeout(Duration::from_secs(90))
        .build()
        // Only fails if the TLS backend cannot initialize; fall back to the
        // default client rather than crash.
        .unwrap_or_else(|e| {
            tracing::error!("Failed to build HTTP client, using defaults: {}", e);
            reqwest::Client::new()
        })
}

static CLIENT: Lazy<reqwest::Client> =
    Lazy::new(|| build(reqwest::Client::builder().timeout(REQUEST_TIMEOUT)));

static STREAM_CLIENT: Lazy<reqwest::Client> =
    Lazy::new(|| build(reqwest::Client::builder().read_timeout(STREAM_IDLE_TIMEOUT)));

/// Client for normal request/response calls.
pub fn client() -> reqwest::Client {
    CLIENT.clone()
}

/// Client for streamed responses.
pub fn stream_client() -> reqwest::Client {
    STREAM_CLIENT.clone()
}
