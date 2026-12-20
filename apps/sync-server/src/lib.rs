//! Tabla sync and share server. One binary, one SQLite file.
//!
//! - `/api/v1/sync/*`: HLC delta push and pull for one person's devices, behind a bearer token.
//! - `/api/v1/shares`: stores share links as ciphertext only (the key stays in the link's fragment).
//! - `/s/<token>`: the public page that fetches the ciphertext and decrypts it in the browser.

pub mod auth;
pub mod config;
pub mod contracts;
pub mod db;
pub mod rate_limit;
pub mod routes;

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::header::{HeaderName, HeaderValue, CACHE_CONTROL, RETRY_AFTER};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use sqlx::SqlitePool;

use crate::config::Config;
use crate::rate_limit::RateLimiter;

/// At most this many (address, share) pairs are remembered by the passcode limiter.
pub const RATE_LIMIT_MAX_KEYS: usize = 100_000;
/// At most this many open (address, share) pairs one client address may hold in the passcode limiter.
pub const RATE_LIMIT_MAX_KEYS_PER_IP: usize = 1_000;

#[derive(Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub token_hash: [u8; 32],
    pub public_base_url: Arc<str>,
    pub unlock_limiter: Arc<RateLimiter>,
    /// Epoch milliseconds. Tests pass their own clock to move time.
    pub now_ms: Arc<dyn Fn() -> i64 + Send + Sync>,
}

impl AppState {
    pub fn new(pool: SqlitePool, config: &Config) -> Self {
        Self {
            pool,
            token_hash: config.token_hash,
            public_base_url: Arc::from(config.public_base_url.as_str()),
            unlock_limiter: Arc::new(RateLimiter::new(contracts::SHARE_UNLOCK_RATE_MAX, contracts::SHARE_UNLOCK_RATE_WINDOW_MS, RATE_LIMIT_MAX_KEYS).with_max_keys_per_ip(RATE_LIMIT_MAX_KEYS_PER_IP)),
            now_ms: Arc::new(system_now_ms),
        }
    }

    pub fn now(&self) -> i64 {
        (self.now_ms)()
    }
}

pub fn system_now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Every refusal the API makes, as `{ "error": <code>, "message": <text> }`.
#[derive(Debug)]
pub enum ApiError {
    Unauthorized,
    BadRequest(String),
    Forbidden(&'static str),
    NotFound,
    Gone,
    TooLarge(&'static str),
    /// Seconds until the next try is allowed.
    RateLimited(u64),
    Internal,
}

impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        // The error may quote SQL but never a payload; it goes to the log, not to the caller.
        tracing::error!(error = %err, "database error");
        Self::Internal
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code, message): (StatusCode, &str, String) = match &self {
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized", "A valid access token is required.".into()),
            Self::BadRequest(m) => (StatusCode::BAD_REQUEST, "bad_request", m.clone()),
            Self::Forbidden(m) => (StatusCode::FORBIDDEN, "forbidden", (*m).into()),
            Self::NotFound => (StatusCode::NOT_FOUND, "not_found", "Not found.".into()),
            Self::Gone => (StatusCode::GONE, "expired", "This link has expired.".into()),
            Self::TooLarge(m) => (StatusCode::PAYLOAD_TOO_LARGE, "too_large", (*m).into()),
            Self::RateLimited(_) => (StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many tries. Try again later.".into()),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "internal", "Something went wrong.".into()),
        };
        let mut response = (status, Json(json!({ "error": code, "message": message }))).into_response();
        response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if let Self::RateLimited(seconds) = self {
            response.headers_mut().insert(RETRY_AFTER, HeaderValue::from(seconds));
            if let Ok(body) = serde_json::to_vec(&json!({ "error": code, "message": message, "retryAfterSeconds": seconds })) {
                *response.body_mut() = body.into();
                response.headers_mut().remove(axum::http::header::CONTENT_LENGTH);
            }
        }
        if status == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(HeaderName::from_static("www-authenticate"), HeaderValue::from_static("Bearer"));
        }
        response
    }
}

pub use routes::app;
