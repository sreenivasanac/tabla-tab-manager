pub mod public_share;
pub mod shares;
pub mod sync;

use std::time::Instant;

use axum::extract::{DefaultBodyLimit, MatchedPath, Request};
use axum::http::header::{HeaderName, HeaderValue};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use crate::auth::require_bearer;
use crate::contracts::{HTTP_BODY_LIMIT, SCHEMA_VERSION, SMALL_BODY_LIMIT};
use crate::AppState;

/// The whole HTTP surface. Sync and share management need the bearer token; `/s/*` and
/// `/api/v1/public/*` are open and can only ever read `shares`.
pub fn app(state: AppState) -> Router {
    let private = Router::new()
        // Uploads take up to 6 MiB; everything else keeps the small default.
        .route("/api/v1/sync/push", post(sync::push).layer(DefaultBodyLimit::max(HTTP_BODY_LIMIT)))
        .route("/api/v1/sync/pull", get(sync::pull))
        .route("/api/v1/shares", post(shares::create).layer(DefaultBodyLimit::max(HTTP_BODY_LIMIT)).get(shares::list))
        .route("/api/v1/shares/{token}", delete(shares::revoke))
        .route_layer(middleware::from_fn_with_state(state.clone(), require_bearer));

    let public = Router::new()
        .route("/healthz", get(healthz))
        .route("/", get(public_share::home))
        .route("/s/assets/share.css", get(public_share::css))
        .route("/s/assets/share.js", get(public_share::js))
        .route("/s/{token}", get(public_share::page))
        .route("/s/{token}/unlock", post(public_share::unlock))
        .route("/api/v1/public/shares/{token}", get(public_share::read));

    Router::new()
        .merge(private)
        .merge(public)
        .layer(DefaultBodyLimit::max(SMALL_BODY_LIMIT))
        .layer(middleware::from_fn(common_headers_and_log))
        .with_state(state)
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "schemaVersion": SCHEMA_VERSION }))
}

/// Headers every answer carries, and one log line per request. The line names the route's
/// pattern (`/s/{token}`), never the address asked for: a share token must not reach a log.
async fn common_headers_and_log(request: Request, next: Next) -> Response {
    let started = Instant::now();
    let method = request.method().clone();
    let route = request.extensions().get::<MatchedPath>().map(|p| p.as_str().to_owned()).unwrap_or_else(|| "(no route)".to_owned());
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(HeaderName::from_static("x-content-type-options"), HeaderValue::from_static("nosniff"));
    headers.insert(HeaderName::from_static("referrer-policy"), HeaderValue::from_static("no-referrer"));
    tracing::info!(%method, route, status = response.status().as_u16(), ms = started.elapsed().as_millis() as u64, "request");
    response
}
