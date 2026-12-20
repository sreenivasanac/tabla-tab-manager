use std::net::SocketAddr;

use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::PasswordVerifier;
use argon2::Argon2;
use axum::extract::{ConnectInfo, FromRequestParts, Path, State};
use axum::http::header::{HeaderName, HeaderValue};
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::Value;

use super::shares::is_token;
use crate::contracts::{SharePublic, UnlockRequest};
use crate::{ApiError, AppState};

const SHARE_HTML: &str = include_str!("../../templates/share.html");
const SHARE_JS: &str = include_str!("../../templates/share.js");
const SHARE_CSS: &str = include_str!("../../templates/share.css");
const HOME_HTML: &str = include_str!("../../templates/home.html");

/// Only this origin's own script and stylesheet run. No inline code, no third party, no framing.
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

fn with_headers(mut response: Response, headers: &[(&'static str, &'static str)]) -> Response {
    for (name, value) in headers {
        response.headers_mut().insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    }
    response
}

fn html(body: &'static str) -> Response {
    // `no-transform`: no proxy may rewrite the page (and so inject a script that could read the key).
    with_headers(body.into_response(), &[("content-type", "text/html; charset=utf-8"), ("cache-control", "no-transform, private"), ("content-security-policy", CSP), ("x-frame-options", "DENY")])
}

pub async fn home() -> Response {
    html(HOME_HTML)
}

/// The same static page for every token: the page itself asks for the ciphertext and decrypts it
/// with the key in `location.hash`, which a browser never sends to any server.
pub async fn page(Path(token): Path<String>) -> Result<Response, ApiError> {
    if !is_token(&token) {
        return Err(ApiError::NotFound);
    }
    Ok(html(SHARE_HTML))
}

pub async fn css() -> Response {
    with_headers(SHARE_CSS.into_response(), &[("content-type", "text/css; charset=utf-8"), ("cache-control", "no-transform, public, max-age=300")])
}

pub async fn js() -> Response {
    with_headers(SHARE_JS.into_response(), &[("content-type", "text/javascript; charset=utf-8"), ("cache-control", "no-transform, public, max-age=300")])
}

/// Who is asking: the address nginx saw (`X-Real-IP`, set from Cloudflare's header and overwritten
/// on every request), or the socket's peer when the header is absent. The header can be believed
/// only because the server listens on loopback behind that proxy.
pub struct ClientIp(pub String);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let header = parts.headers.get("x-real-ip").and_then(|v| v.to_str().ok()).map(str::trim).filter(|v| !v.is_empty() && v.len() <= 64);
        let ip = match header {
            Some(ip) => ip.to_owned(),
            None => parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string()).unwrap_or_else(|| "unknown".to_owned()),
        };
        Ok(Self(ip))
    }
}

struct ShareRow {
    share_id: String,
    ciphertext_json: String,
    passcode_hash: Option<String>,
    created_at: i64,
    expires_at: Option<i64>,
}

/// The share behind a token: 404 when it never existed or was revoked, 410 once it has expired.
/// This is the only query the public routes make, and it reads `shares` alone.
async fn find(state: &AppState, token: &str) -> Result<ShareRow, ApiError> {
    if !is_token(token) {
        return Err(ApiError::NotFound);
    }
    let row: Option<(String, String, Option<String>, i64, Option<i64>, Option<i64>)> =
        sqlx::query_as("SELECT share_id, ciphertext_json, passcode_hash, created_at, expires_at, revoked_at FROM shares WHERE token = ?").bind(token).fetch_optional(&state.pool).await?;
    let Some((share_id, ciphertext_json, passcode_hash, created_at, expires_at, revoked_at)) = row else {
        return Err(ApiError::NotFound);
    };
    if revoked_at.is_some() {
        return Err(ApiError::NotFound);
    }
    if expires_at.is_some_and(|at| at <= state.now()) {
        // An expired link loses its data the first time anyone asks for it, not only when its owner next lists links.
        if !ciphertext_json.is_empty() {
            sqlx::query("UPDATE shares SET ciphertext_json = '' WHERE token = ?").bind(token).execute(&state.pool).await?;
        }
        return Err(ApiError::Gone);
    }
    Ok(ShareRow { share_id, ciphertext_json, passcode_hash, created_at, expires_at })
}

fn opened(row: ShareRow) -> Result<Response, ApiError> {
    let ciphertext: Value = serde_json::from_str(&row.ciphertext_json).map_err(|_| ApiError::Internal)?;
    let body = SharePublic::Open { locked: false, share_id: row.share_id, ciphertext, created_at: row.created_at, expires_at: row.expires_at };
    Ok(with_headers(Json(body).into_response(), &[("cache-control", "no-store")]))
}

/// The ciphertext, or `{ locked: true }` without it while a passcode is owed.
pub async fn read(State(state): State<AppState>, Path(token): Path<String>) -> Result<Response, ApiError> {
    let row = find(&state, &token).await?;
    if row.passcode_hash.is_some() {
        let body = SharePublic::Locked { locked: true, expires_at: row.expires_at };
        return Ok(with_headers(Json(body).into_response(), &[("cache-control", "no-store")]));
    }
    opened(row)
}

/// One passcode try. Every try counts against (address, token), right or wrong, before anything
/// is looked up, so guessing is slow and an unknown token costs the same as a wrong passcode.
pub async fn unlock(State(state): State<AppState>, Path(token): Path<String>, ClientIp(ip): ClientIp, Json(request): Json<UnlockRequest>) -> Result<Response, ApiError> {
    if !is_token(&token) {
        return Err(ApiError::NotFound);
    }
    state.unlock_limiter.check((ip, token.clone()), state.now()).map_err(ApiError::RateLimited)?;
    let row = find(&state, &token).await?;
    let Some(hash) = row.passcode_hash.clone() else {
        return opened(row);
    };
    if request.passcode.len() > 256 {
        return Err(ApiError::Forbidden("That passcode is not right."));
    }
    let passcode = request.passcode;
    let matches = tokio::task::spawn_blocking(move || PasswordHash::new(&hash).map(|parsed| Argon2::default().verify_password(passcode.as_bytes(), &parsed).is_ok()).unwrap_or(false)).await.unwrap_or(false);
    if !matches {
        return Err(ApiError::Forbidden("That passcode is not right."));
    }
    opened(row)
}
