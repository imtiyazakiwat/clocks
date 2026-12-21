//! Mobile screen share.
//!
//! Stores the user's LiveKit server credentials and mints short-lived room
//! tokens for the desktop viewer and the device sharing its screen (the
//! Android companion app or the browser share page in web-share/). The API secret
//! never leaves this module: the webview only ever receives signed tokens.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const CONFIG_FILE: &str = "mobile_share.json";
/// Identity the desktop joins with. The Android app stops sharing when this
/// participant leaves the room, so keep the two in sync.
const DESKTOP_IDENTITY: &str = "clocks-desktop";
const DESKTOP_TOKEN_TTL_SECS: u64 = 6 * 60 * 60;
/// How long a join link stays usable. LiveKit only checks expiry when joining,
/// so an already-connected device is not cut off when this passes.
const SHARER_TOKEN_TTL_SECS: u64 = 5 * 60 * 60;
const ADMIN_TOKEN_TTL_SECS: u64 = 60;
/// Tolerates a desktop clock that runs slightly ahead of the LiveKit server.
const NBF_SKEW_SECS: u64 = 60;
const JOIN_LINK_PREFIX: &str = "clocks-share://join";
const ROOM_PREFIX: &str = "clocks-";
/// The hosted share page: web-share/ on Cloudflare Pages, published with
/// `npm run web-share:deploy`. Join links use it unless Settings has another
/// Share page URL. Keep in sync with src/lib/mobile-share/api.ts.
const DEFAULT_WEB_SHARE_URL: &str = "https://clocks-share.pages.dev/";

#[derive(Serialize, Deserialize, Default, Clone)]
struct StoredConfig {
    url: String,
    api_key: String,
    api_secret: String,
    /// Where the browser share page (web-share/) is hosted, for computers.
    #[serde(default)]
    web_share_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConfig {
    url: String,
    api_key: String,
    has_secret: bool,
    web_share_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    room: String,
    server_url: String,
    desktop_token: String,
    /// `clocks-share://` link for the Android app.
    join_link: String,
    /// `https://…/#u=…&t=…` share page link for every device: it opens the
    /// Android app on a phone, and shares from the browser on a computer.
    web_link: String,
    /// Unix seconds after which the join link can no longer be used.
    link_expires_at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create app data dir: {}", e))?;
    Ok(dir.join(CONFIG_FILE))
}

fn read_config(app: &AppHandle) -> Result<Option<StoredConfig>, String> {
    let path = config_path(app)?;
    if !path.exists() {
        return Ok(None);
    }
    let content =
        fs::read_to_string(&path).map_err(|e| format!("Failed to read config: {}", e))?;
    Ok(serde_json::from_str(&content).ok())
}

fn require_config(app: &AppHandle) -> Result<StoredConfig, String> {
    match read_config(app)? {
        Some(cfg) if !cfg.url.is_empty() && !cfg.api_key.is_empty() && !cfg.api_secret.is_empty() => {
            Ok(cfg)
        }
        _ => Err("Mobile screen share is not configured. Add your LiveKit server in Settings.".into()),
    }
}

fn write_config(app: &AppHandle, cfg: &StoredConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let content =
        serde_json::to_string(cfg).map_err(|e| format!("Failed to serialize config: {}", e))?;
    fs::write(&path, content).map_err(|e| format!("Failed to write config: {}", e))?;
    // The file holds an API secret: keep it readable by the current user only.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to restrict config permissions: {}", e))?;
    }
    Ok(())
}

fn to_public(cfg: &StoredConfig) -> PublicConfig {
    PublicConfig {
        url: cfg.url.clone(),
        api_key: cfg.api_key.clone(),
        has_secret: !cfg.api_secret.is_empty(),
        // A saved quick tunnel shows as empty, which means the hosted page.
        web_share_url: cfg.web_share_url.clone().filter(|url| !is_quick_tunnel(url)),
    }
}

/// Cloudflare quick tunnels (*.trycloudflare.com) get a new random address
/// every time they start, so a saved one soon stops working.
fn is_quick_tunnel(url: &str) -> bool {
    let host = url
        .split("://")
        .nth(1)
        .unwrap_or(url)
        .split(['/', ':', '?', '#'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    host == "trycloudflare.com" || host.ends_with(".trycloudflare.com")
}

/// Where join links point: the Share page URL from Settings, or the hosted
/// page. Quick tunnel addresses saved by older versions are ignored.
fn share_page(cfg: &StoredConfig) -> &str {
    cfg.web_share_url
        .as_deref()
        .filter(|url| !is_quick_tunnel(url))
        .unwrap_or(DEFAULT_WEB_SHARE_URL)
}

/// The share page needs a secure context for screen capture: HTTPS, or
/// localhost while testing.
fn normalize_web_share_url(url: &str) -> Result<Option<String>, String> {
    let url = url.trim();
    if url.is_empty() {
        return Ok(None);
    }
    let url = url.split('#').next().unwrap_or(url);
    let secure = url.starts_with("https://")
        || url.starts_with("http://localhost")
        || url.starts_with("http://127.0.0.1");
    let has_host = url.split("://").nth(1).is_some_and(|rest| !rest.is_empty());
    if !secure || !has_host || url.contains(char::is_whitespace) {
        return Err("Share page URL must start with https:// (browsers only allow screen sharing on secure pages)".into());
    }
    if is_quick_tunnel(url) {
        return Err(format!(
            "Quick tunnel addresses (trycloudflare.com) change every time the tunnel restarts. Leave Share page URL empty to use the hosted page, {}",
            DEFAULT_WEB_SHARE_URL
        ));
    }
    Ok(Some(url.to_string()))
}

fn normalize_url(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/');
    let host = url
        .strip_prefix("wss://")
        .ok_or("LiveKit URL must start with wss:// (for example wss://my-project.livekit.cloud)")?;
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err("LiveKit URL is missing a host".into());
    }
    Ok(url.to_string())
}

/// Base URL for LiveKit's HTTP (Twirp) server API.
fn http_base(ws_url: &str) -> String {
    ws_url.replacen("wss://", "https://", 1)
}

/// Signs a LiveKit access token (HS256 JWT).
/// See https://docs.livekit.io/home/get-started/authentication/
fn sign_token(
    cfg: &StoredConfig,
    identity: Option<&str>,
    name: Option<&str>,
    ttl_secs: u64,
    video_grant: Value,
) -> Result<String, String> {
    let now = now_secs();
    let mut claims = json!({
        "iss": cfg.api_key,
        "nbf": now.saturating_sub(NBF_SKEW_SECS),
        "exp": now + ttl_secs,
        "video": video_grant,
    });
    if let Some(identity) = identity {
        claims["sub"] = json!(identity);
    }
    if let Some(name) = name {
        claims["name"] = json!(name);
    }

    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&claims).map_err(|e| format!("Failed to encode token: {}", e))?,
    );
    let signing_input = format!("{}.{}", header, payload);
    let key = hmac::Key::new(hmac::HMAC_SHA256, cfg.api_secret.as_bytes());
    let signature = hmac::sign(&key, signing_input.as_bytes());
    Ok(format!(
        "{}.{}",
        signing_input,
        URL_SAFE_NO_PAD.encode(signature.as_ref())
    ))
}

/// Percent-encodes everything except RFC 3986 unreserved characters.
fn encode_component(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{:02X}", b),
        })
        .collect()
}

fn random_hex() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Calls a LiveKit RoomService method with a short-lived admin token.
async fn room_service(
    cfg: &StoredConfig,
    method: &str,
    grant: Value,
    body: Value,
) -> Result<reqwest::Response, String> {
    let token = sign_token(cfg, None, None, ADMIN_TOKEN_TTL_SECS, grant)?;
    let endpoint = format!("{}/twirp/livekit.RoomService/{}", http_base(&cfg.url), method);
    crate::http::client()
        .post(endpoint)
        .bearer_auth(token)
        .json(&body)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Could not reach the LiveKit server: {}", e))
}

#[tauri::command]
pub fn mobile_share_get_config(app: AppHandle) -> Result<Option<PublicConfig>, String> {
    Ok(read_config(&app)?.map(|cfg| to_public(&cfg)))
}

/// Saves the LiveKit server settings. An empty `api_secret` keeps the stored one,
/// so the settings UI never needs to read the secret back.
#[tauri::command]
pub fn mobile_share_save_config(
    app: AppHandle,
    url: String,
    api_key: String,
    api_secret: Option<String>,
    web_share_url: Option<String>,
) -> Result<PublicConfig, String> {
    let url = normalize_url(&url)?;
    let web_share_url = normalize_web_share_url(web_share_url.as_deref().unwrap_or(""))?;
    let api_key = api_key.trim().to_string();
    if api_key.is_empty() {
        return Err("API key is required".into());
    }

    let existing_secret = read_config(&app)?.map(|c| c.api_secret).unwrap_or_default();
    let api_secret = match api_secret.map(|s| s.trim().to_string()) {
        Some(s) if !s.is_empty() => s,
        _ if !existing_secret.is_empty() => existing_secret,
        _ => return Err("API secret is required".into()),
    };

    let cfg = StoredConfig {
        url,
        api_key,
        api_secret,
        web_share_url,
    };
    write_config(&app, &cfg)?;
    Ok(to_public(&cfg))
}

#[tauri::command]
pub fn mobile_share_clear_config(app: AppHandle) -> Result<(), String> {
    let path = config_path(&app)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("Failed to remove config: {}", e))?;
    }
    Ok(())
}

/// Verifies the stored URL and credentials against the LiveKit server.
#[tauri::command]
pub async fn mobile_share_test_connection(app: AppHandle) -> Result<(), String> {
    let cfg = require_config(&app)?;
    let res = room_service(&cfg, "ListRooms", json!({ "roomList": true }), json!({})).await?;
    match res.status().as_u16() {
        200..=299 => Ok(()),
        401 | 403 => Err("LiveKit rejected the API key or secret".into()),
        code => Err(format!("LiveKit server returned HTTP {}", code)),
    }
}

/// Creates a fresh room and returns a viewer token for the desktop plus a
/// join links for a phone or computer. The sharer token can only publish a screen share
/// track and cannot subscribe to anything.
#[tauri::command]
pub fn mobile_share_start_session(app: AppHandle) -> Result<SessionInfo, String> {
    let cfg = require_config(&app)?;
    let room = format!("{}{}", ROOM_PREFIX, random_hex());

    let desktop_token = sign_token(
        &cfg,
        Some(DESKTOP_IDENTITY),
        Some("Clocks desktop"),
        DESKTOP_TOKEN_TTL_SECS,
        json!({
            "room": room,
            "roomJoin": true,
            "canPublish": false,
            "canPublishData": false,
            "canSubscribe": true,
        }),
    )?;

    // One sharer per session: a phone or a computer. A second device using the
    // same link replaces the first because the identity is the same.
    let sharer_identity = format!("sharer-{}", &random_hex()[..8]);
    let sharer_token = sign_token(
        &cfg,
        Some(&sharer_identity),
        Some("Shared screen"),
        SHARER_TOKEN_TTL_SECS,
        json!({
            "room": room,
            "roomJoin": true,
            "canPublish": true,
            "canPublishSources": ["screen_share"],
            "canPublishData": false,
            "canSubscribe": false,
        }),
    )?;

    let params = format!(
        "u={}&t={}",
        encode_component(&cfg.url),
        encode_component(&sharer_token)
    );
    let join_link = format!("{}?{}", JOIN_LINK_PREFIX, params);
    // The token goes in the fragment, which browsers never send to the host.
    let web_link = format!("{}#{}", share_page(&cfg), params);

    Ok(SessionInfo {
        room,
        server_url: cfg.url,
        desktop_token,
        join_link,
        web_link,
        link_expires_at: now_secs() + SHARER_TOKEN_TTL_SECS,
    })
}

/// Deletes the room so a connected phone or computer is disconnected immediately.
#[tauri::command]
pub async fn mobile_share_end_session(app: AppHandle, room: String) -> Result<(), String> {
    let valid = room
        .strip_prefix(ROOM_PREFIX)
        .is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()));
    if !valid {
        return Err("Invalid room name".into());
    }
    let cfg = require_config(&app)?;
    let res = room_service(
        &cfg,
        "DeleteRoom",
        json!({ "roomCreate": true }),
        json!({ "room": room }),
    )
    .await?;
    match res.status().as_u16() {
        // 404: the room already closed (for example after everyone left).
        200..=299 | 404 => Ok(()),
        code => Err(format!("Failed to end session: LiveKit returned HTTP {}", code)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> StoredConfig {
        StoredConfig {
            url: "wss://example.livekit.cloud".into(),
            api_key: "APIkey".into(),
            api_secret: "secret".into(),
            web_share_url: None,
        }
    }

    #[test]
    fn web_share_url_must_be_secure() {
        assert_eq!(normalize_web_share_url("  ").unwrap(), None);
        assert_eq!(
            normalize_web_share_url("https://me.github.io/share/#old").unwrap(),
            Some("https://me.github.io/share/".into())
        );
        assert!(normalize_web_share_url("http://localhost:4173/").unwrap().is_some());
        assert!(normalize_web_share_url("http://example.com/").is_err());
        assert!(normalize_web_share_url("https://").is_err());
    }

    #[test]
    fn links_use_the_hosted_page_unless_another_is_set() {
        let mut cfg = cfg();
        assert_eq!(share_page(&cfg), "https://clocks-share.pages.dev/");
        cfg.web_share_url = Some("https://me.github.io/share/".into());
        assert_eq!(share_page(&cfg), "https://me.github.io/share/");
        // Saved by an older version; that tunnel address is long gone.
        cfg.web_share_url = Some("https://monetary-belt.trycloudflare.com/".into());
        assert_eq!(share_page(&cfg), "https://clocks-share.pages.dev/");
        assert_eq!(to_public(&cfg).web_share_url, None);
    }

    #[test]
    fn quick_tunnel_urls_are_not_saved() {
        assert!(is_quick_tunnel("https://a-b-c.trycloudflare.com/"));
        assert!(is_quick_tunnel("https://A-B.TryCloudflare.com:443/x"));
        assert!(!is_quick_tunnel("https://clocks-share.pages.dev/"));
        assert!(!is_quick_tunnel("https://trycloudflare.com.evil.example/"));
        assert!(normalize_web_share_url("https://a-b-c.trycloudflare.com/").is_err());
    }

    #[test]
    fn old_config_files_still_parse() {
        let cfg: StoredConfig =
            serde_json::from_str(r#"{"url":"wss://a","api_key":"k","api_secret":"s"}"#).unwrap();
        assert_eq!(cfg.web_share_url, None);
    }

    #[test]
    fn token_has_three_parts_and_valid_signature() {
        let token = sign_token(&cfg(), Some("id"), None, 60, json!({"roomJoin": true})).unwrap();
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);

        let key = hmac::Key::new(hmac::HMAC_SHA256, b"secret");
        let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        hmac::verify(&key, format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig).unwrap();

        let claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["iss"], "APIkey");
        assert_eq!(claims["sub"], "id");
        assert!(claims["exp"].as_u64().unwrap() > claims["nbf"].as_u64().unwrap());
    }

    #[test]
    fn url_must_be_wss() {
        assert_eq!(
            normalize_url(" wss://a.livekit.cloud/ ").unwrap(),
            "wss://a.livekit.cloud"
        );
        assert!(normalize_url("https://a.livekit.cloud").is_err());
        assert!(normalize_url("wss://").is_err());
    }

    #[test]
    fn encodes_link_components() {
        assert_eq!(encode_component("wss://a.b"), "wss%3A%2F%2Fa.b");
        assert_eq!(encode_component("aZ09-_.~"), "aZ09-_.~");
    }
}
