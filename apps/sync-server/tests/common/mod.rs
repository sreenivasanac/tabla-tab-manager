#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, Response, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tabla_sync_server::config::Config;
use tabla_sync_server::{app, db, AppState};
use tower::ServiceExt;

pub const TOKEN: &str = "test-token-not-a-real-secret";
pub const START_MS: i64 = 1_766_000_000_000;

pub fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures").join(name);
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))).expect("fixture is JSON")
}

pub fn token_hash_hex(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub struct Server {
    pub app: Router,
    pub state: AppState,
    pub clock: Arc<AtomicI64>,
}

impl Server {
    pub async fn new() -> Self {
        Self::with_database("sqlite::memory:").await
    }

    pub async fn with_database(url: &str) -> Self {
        let hash = token_hash_hex(TOKEN);
        let config = Config::from_lookup(|key| match key {
            "TABLA_AUTH_TOKEN_HASH" => Some(hash.clone()),
            "PUBLIC_BASE_URL" => Some("https://tabla.example.com".into()),
            _ => None,
        })
        .expect("test config");
        let pool = db::connect(url).await.expect("database");
        let clock = Arc::new(AtomicI64::new(START_MS));
        let mut state = AppState::new(pool, &config);
        let now = clock.clone();
        state.now_ms = Arc::new(move || now.load(Ordering::SeqCst));
        Self { app: app(state.clone()), state, clock }
    }

    pub fn advance(&self, ms: i64) {
        self.clock.fetch_add(ms, Ordering::SeqCst);
    }

    pub async fn send(&self, request: Request<Body>) -> Response<Body> {
        self.app.clone().oneshot(request).await.expect("the router answers")
    }

    pub async fn json(&self, request: Request<Body>) -> (StatusCode, Value) {
        let response = self.send(request).await;
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.expect("body");
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    pub async fn push(&self, device: &str, base: Option<&str>, items: Vec<Value>) -> (StatusCode, Value) {
        let mut body = json!({ "schemaVersion": 1, "deviceId": device, "batchId": "b1", "items": items });
        if let Some(base) = base {
            body["baseServerCursor"] = json!(base);
        }
        self.json(authed("POST", "/api/v1/sync/push").body(Body::from(body.to_string())).unwrap()).await
    }

    pub async fn pull(&self, cursor: &str, limit: Option<u32>) -> Value {
        let uri = match limit {
            Some(l) => format!("/api/v1/sync/pull?cursor={cursor}&limit={l}"),
            None => format!("/api/v1/sync/pull?cursor={cursor}"),
        };
        let (status, body) = self.json(authed("GET", &uri).body(Body::empty()).unwrap()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    /// Creates a share from the golden vector's ciphertext. Returns its token.
    pub async fn share(&self, extra: Value) -> String {
        let mut body = json!({ "shareId": "sh_golden_1", "ciphertext": fixture("golden-encrypted.vector.json")["share"]["payload"] });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            body[k] = v;
        }
        let (status, created) = self.json(authed("POST", "/api/v1/shares").body(Body::from(body.to_string())).unwrap()).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        created["token"].as_str().expect("token").to_owned()
    }

    pub async fn unlock(&self, token: &str, passcode: &str, real_ip: Option<&str>, peer: Option<&str>) -> Response<Body> {
        let mut request = Request::builder().method("POST").uri(format!("/s/{token}/unlock")).header("content-type", "application/json");
        if let Some(ip) = real_ip {
            request = request.header("x-real-ip", ip);
        }
        let mut request = request.body(Body::from(json!({ "passcode": passcode }).to_string())).unwrap();
        if let Some(peer) = peer {
            request.extensions_mut().insert(ConnectInfo(peer.parse::<SocketAddr>().expect("peer address")));
        }
        self.send(request).await
    }
}

pub fn authed(method: &str, uri: &str) -> axum::http::request::Builder {
    Request::builder().method(method).uri(uri).header("authorization", format!("Bearer {TOKEN}")).header("content-type", "application/json")
}

pub fn anonymous(method: &str, uri: &str) -> axum::http::request::Builder {
    Request::builder().method(method).uri(uri).header("content-type", "application/json")
}

pub fn hlc(ms: i64, device8: &str) -> String {
    format!("{ms:013}:0000:{device8}")
}

pub fn tab(id: &str, clock: &str, title: &str) -> Value {
    json!({ "entityType": "tab", "entityId": id, "hlc": clock, "state": 0, "encrypted": false,
      "payload": { "spaceId": "S1", "title": title, "url": format!("https://example.com/{id}"), "fieldHlcs": { "title": clock } } })
}

pub async fn body_text(response: Response<Body>) -> String {
    String::from_utf8(axum::body::to_bytes(response.into_body(), usize::MAX).await.expect("body").to_vec()).expect("utf8")
}
