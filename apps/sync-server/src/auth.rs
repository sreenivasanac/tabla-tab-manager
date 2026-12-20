use axum::extract::{Request, State};
use axum::http::header::AUTHORIZATION;
use axum::middleware::Next;
use axum::response::Response;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::{ApiError, AppState};

/// True when `header` is `Bearer <token>` and SHA-256(token) is the configured hash. The digests
/// are compared in constant time; the token itself is never stored or logged.
pub fn bearer_matches(header: Option<&str>, expected_hash: &[u8; 32]) -> bool {
    let Some(token) = header.and_then(|h| h.strip_prefix("Bearer ")).map(str::trim).filter(|t| !t.is_empty()) else {
        // Still hash something, so a missing header takes as long as a wrong token.
        let _ = Sha256::digest(b"").as_slice().ct_eq(expected_hash);
        return false;
    };
    let digest = Sha256::digest(token.as_bytes());
    bool::from(digest.as_slice().ct_eq(expected_hash))
}

/// Guards the sync routes and the share management routes.
pub async fn require_bearer(State(state): State<AppState>, request: Request, next: Next) -> Result<Response, ApiError> {
    let header = request.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok());
    if !bearer_matches(header, &state.token_hash) {
        return Err(ApiError::Unauthorized);
    }
    Ok(next.run(request).await)
}
