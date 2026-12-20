//! serde mirrors of the contracts in `packages/shared-schema/src/contracts.ts`. The TypeScript
//! (zod), Swift (Codable) and Rust shapes are all held to `tests/fixtures/golden-*.json`.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

pub const SCHEMA_VERSION: u32 = 1;
/// Encoded JSON of one push request stays under this (1 MiB). `SYNC_PUSH_MAX_BYTES` in constants.ts.
pub const SYNC_PUSH_MAX_BYTES: usize = 1_048_576;
/// The largest request body any route takes (6 MiB). `HTTP_BODY_LIMIT` in constants.ts.
pub const HTTP_BODY_LIMIT: usize = 6_291_456;
/// The limit for routes that take only a small JSON body.
pub const SMALL_BODY_LIMIT: usize = 1_048_576;
pub const SYNC_PULL_LIMIT_DEFAULT: i64 = 500;
pub const SYNC_PULL_LIMIT_MAX: i64 = 1000;
pub const SHARE_DEFAULT_TTL_DAYS: i64 = 30;
pub const SHARE_MAX_TTL_DAYS: i64 = 365;
pub const SHARE_UNLOCK_RATE_MAX: u32 = 5;
pub const SHARE_UNLOCK_RATE_WINDOW_MS: i64 = 600_000;
pub const SHARE_AAD_PREFIX: &str = "tabla-share:v1:";
pub const ENTITY_TYPES: [&str; 4] = ["group", "space", "tab", "tabGroup"];

/// `EncryptedPayloadV1`. The server stores it as it came and can read none of it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct EncryptedPayload {
    pub v: u32,
    pub alg: String,
    /// `PBKDF2-SHA256` for a sync item, `none` for a share (its random key stays in the link).
    pub kdf: String,
    #[serde(rename = "saltB64")]
    pub salt_b64: String,
    #[serde(rename = "ivB64")]
    pub iv_b64: String,
    pub aad: String,
    #[serde(rename = "ctB64")]
    pub ct_b64: String,
}

impl EncryptedPayload {
    pub fn is_supported(&self) -> bool {
        self.v == 1 && self.alg == "AES-256-GCM" && (self.kdf == "PBKDF2-SHA256" || self.kdf == "none")
    }
}

/// `<epochMs_13>:<counter_4hex>:<deviceId_8>`: fixed width, so string order is time order.
pub fn is_hlc(value: &str) -> bool {
    let b = value.as_bytes();
    b.len() == 27
        && b[13] == b':'
        && b[18] == b':'
        && b[..13].iter().all(u8::is_ascii_digit)
        && b[14..18].iter().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
        && b[19..].iter().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase())
}

/// `SyncItemV1`: one entity as it travels. Fields a newer client adds beside the known ones are kept.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncItem {
    pub entity_type: String,
    pub entity_id: String,
    pub hlc: String,
    pub state: u8,
    pub encrypted: bool,
    pub payload: Value,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Why the server will not store an item: the `code` of a `rejected` entry.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Reject {
    Invalid,
    TooLarge,
    Schema,
}

impl Reject {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::TooLarge => "too_large",
            Self::Schema => "schema",
        }
    }
}

impl SyncItem {
    /// The checks the zod schema makes: a known type, a real clock, a known state, and a payload
    /// whose shape matches the `encrypted` flag.
    pub fn validate(&self) -> Result<(), (Reject, &'static str)> {
        if !ENTITY_TYPES.contains(&self.entity_type.as_str()) {
            return Err((Reject::Invalid, "unknown entity type"));
        }
        if self.entity_id.is_empty() || self.entity_id.len() > 128 {
            return Err((Reject::Invalid, "entity id is empty or too long"));
        }
        if self.state > 2 {
            return Err((Reject::Invalid, "state is 0, 1 or 2"));
        }
        if self.encrypted {
            match serde_json::from_value::<EncryptedPayload>(self.payload.clone()) {
                Ok(p) if p.is_supported() => Ok(()),
                _ => Err((Reject::Schema, "an encrypted item must carry a supported envelope")),
            }
        } else if self.payload.is_object() {
            Ok(())
        } else {
            Err((Reject::Schema, "a plain item carries an object"))
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushRequest {
    pub schema_version: u32,
    pub device_id: String,
    pub batch_id: String,
    /// The last server change the device has merged. An item another device changed after it
    /// comes back as a conflict instead of being overwritten.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_server_cursor: Option<String>,
    pub items: Vec<SyncItem>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rejected {
    pub entity_type: String,
    pub entity_id: String,
    pub hlc: String,
    pub code: String,
    pub message: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub entity_type: String,
    pub entity_id: String,
    pub server_item: SyncItem,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushResponse {
    pub accepted: u32,
    pub server_cursor: String,
    pub rejected: Vec<Rejected>,
    pub conflicts: Vec<Conflict>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncPullResponse {
    pub schema_version: u32,
    pub server_cursor: String,
    pub has_more: bool,
    /// True when nothing was ever pushed. A client never takes this as "delete what you have".
    pub is_empty_store: bool,
    /// Which database answered: made once, with the database. A reset server has another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_id: Option<String>,
    pub items: Vec<SyncItem>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `SyncEnvelopeV1`: the three bodies under one tag, as the golden fixture holds them.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", content = "body", rename_all = "camelCase")]
pub enum SyncEnvelope {
    Push(SyncPushRequest),
    PushResponse(SyncPushResponse),
    PullResponse(SyncPullResponse),
}

/// `ShareBundleV1`: what a share decrypts to. The server never sees one; the type is here so all
/// three languages are held to the same golden fixture.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShareBundle {
    pub schema_version: u32,
    pub share_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub spaces: Vec<ShareSpace>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ShareSpace {
    pub title: String,
    pub color: String,
    pub tabs: Vec<ShareTab>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ShareTab {
    pub title: String,
    pub url: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Tells a field that was left out (`None`) from one sent as `null` (`Some(None)`).
fn explicit_null<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(d).map(Some)
}

/// `ShareCreateRequestV1`.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShareCreateRequest {
    pub share_id: String,
    pub ciphertext: EncryptedPayload,
    #[serde(default)]
    pub passcode: Option<String>,
    /// Left out: the default (30 days). `null`: the link does not expire.
    #[serde(default, deserialize_with = "explicit_null")]
    pub expires_in_days: Option<Option<i64>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShareMeta {
    pub token: String,
    pub share_id: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub has_passcode: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ShareList {
    pub shares: Vec<ShareMeta>,
}

/// `SharePublicResponseV1`: the ciphertext, or only `locked` while a passcode is owed.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum SharePublic {
    #[serde(rename_all = "camelCase")]
    Open { locked: bool, share_id: String, ciphertext: Value, created_at: i64, expires_at: Option<i64> },
    #[serde(rename_all = "camelCase")]
    Locked { locked: bool, expires_at: Option<i64> },
}

#[derive(Deserialize, Clone, Debug)]
pub struct UnlockRequest {
    pub passcode: String,
}
