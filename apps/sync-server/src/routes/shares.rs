use argon2::password_hash::PasswordHasher;
use argon2::Argon2;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::header::{HeaderValue, CACHE_CONTROL};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::json;

use crate::contracts::{ShareCreateRequest, ShareList, ShareMeta, SHARE_AAD_PREFIX, SHARE_DEFAULT_TTL_DAYS, SHARE_MAX_TTL_DAYS};
use crate::{ApiError, AppState};

const DAY_MS: i64 = 86_400_000;

fn no_store(status: StatusCode, body: impl IntoResponse) -> Response {
    let mut response = (status, body).into_response();
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Letters, digits, `-` and `_` only: what a token or a share id may be made of.
pub fn is_token(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// 128 random bits, URL-safe: the unguessable part of a share link's path.
fn new_token() -> String {
    let mut bytes = [0u8; 16];
    rand::fill(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Links that have expired keep their row (so the page can say "expired") but lose their data.
pub async fn drop_expired_ciphertext(state: &AppState) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE shares SET ciphertext_json = '' WHERE expires_at IS NOT NULL AND expires_at <= ? AND ciphertext_json <> ''").bind(state.now()).execute(&state.pool).await?;
    Ok(())
}

/// Stores a share. The body is ciphertext made on the device; the server checks its shape and
/// that it is bound to this share id, and never learns the key.
pub async fn create(State(state): State<AppState>, body: Bytes) -> Result<Response, ApiError> {
    let request: ShareCreateRequest = serde_json::from_slice(&body).map_err(|e| ApiError::BadRequest(format!("Malformed share: {e}")))?;
    if !is_token(&request.share_id) {
        return Err(ApiError::BadRequest("shareId is 1 to 64 letters, digits, - or _.".into()));
    }
    let c = &request.ciphertext;
    if !c.is_supported() || c.kdf != "none" || c.aad != format!("{SHARE_AAD_PREFIX}{}", request.share_id) || c.ct_b64.is_empty() || c.iv_b64.is_empty() {
        return Err(ApiError::BadRequest("A share is AES-256-GCM ciphertext with a random key, bound to its shareId.".into()));
    }
    let expires_at = match request.expires_in_days {
        None => Some(state.now() + SHARE_DEFAULT_TTL_DAYS * DAY_MS),
        Some(None) => None,
        Some(Some(days)) if (1..=SHARE_MAX_TTL_DAYS).contains(&days) => Some(state.now() + days * DAY_MS),
        Some(Some(_)) => return Err(ApiError::BadRequest("expiresInDays is 1 to 365, or null for a link that does not expire.".into())),
    };
    let passcode_hash = match request.passcode.as_deref() {
        None => None,
        Some(p) if p.is_empty() || p.len() > 256 => return Err(ApiError::BadRequest("A passcode is 1 to 256 characters.".into())),
        Some(p) => {
            let passcode = p.to_owned();
            // Argon2id is slow on purpose: it runs off the async threads.
            let hashed = tokio::task::spawn_blocking(move || Argon2::default().hash_password(passcode.as_bytes()).map(|h| h.to_string())).await;
            match hashed {
                Ok(Ok(hash)) => Some(hash),
                _ => return Err(ApiError::Internal),
            }
        }
    };
    let ciphertext_json = serde_json::to_string(&request.ciphertext).map_err(|_| ApiError::Internal)?;
    let token = new_token();
    let created_at = state.now();
    drop_expired_ciphertext(&state).await?;
    sqlx::query("INSERT INTO shares (token, share_id, ciphertext_json, passcode_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(&token)
        .bind(&request.share_id)
        .bind(&ciphertext_json)
        .bind(&passcode_hash)
        .bind(created_at)
        .bind(expires_at)
        .execute(&state.pool)
        .await?;
    let meta = ShareMeta { url: Some(format!("{}/s/{token}", state.public_base_url)), token, share_id: request.share_id, created_at, expires_at, has_passcode: passcode_hash.is_some(), revoked_at: None };
    Ok(no_store(StatusCode::CREATED, Json(meta)))
}

/// The links that still work or have merely expired: facts about them, never their ciphertext.
pub async fn list(State(state): State<AppState>) -> Result<Response, ApiError> {
    drop_expired_ciphertext(&state).await?;
    let rows: Vec<(String, String, i64, Option<i64>, Option<String>)> =
        sqlx::query_as("SELECT token, share_id, created_at, expires_at, passcode_hash FROM shares WHERE revoked_at IS NULL ORDER BY created_at DESC, token").fetch_all(&state.pool).await?;
    let shares = rows.into_iter().map(|(token, share_id, created_at, expires_at, hash)| ShareMeta { token, share_id, created_at, expires_at, has_passcode: hash.is_some(), url: None, revoked_at: None }).collect();
    Ok(no_store(StatusCode::OK, Json(ShareList { shares })))
}

/// Turns a link off for good and drops its ciphertext.
pub async fn revoke(State(state): State<AppState>, Path(token): Path<String>) -> Result<Response, ApiError> {
    if !is_token(&token) {
        return Err(ApiError::NotFound);
    }
    let done = sqlx::query("UPDATE shares SET revoked_at = ?, ciphertext_json = '', passcode_hash = NULL WHERE token = ? AND revoked_at IS NULL").bind(state.now()).bind(&token).execute(&state.pool).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound);
    }
    Ok(no_store(StatusCode::OK, Json(json!({ "revoked": true }))))
}
