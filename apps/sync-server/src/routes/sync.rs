use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::header::{HeaderValue, CACHE_CONTROL};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::contracts::{
    is_hlc, Conflict, Reject, Rejected, SyncItem, SyncPullResponse, SyncPushRequest, SyncPushResponse, SCHEMA_VERSION, SYNC_PULL_LIMIT_DEFAULT, SYNC_PULL_LIMIT_MAX, SYNC_PUSH_MAX_BYTES,
};
use crate::{ApiError, AppState};

type StoredRow = (String, String, String, i64, i64, String, String, i64, String);

fn no_store(body: impl IntoResponse) -> Response {
    let mut response = body.into_response();
    response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn parse_cursor(raw: Option<&str>) -> Result<Option<i64>, ApiError> {
    match raw {
        None | Some("") => Ok(None),
        Some(v) => v.parse::<i64>().ok().filter(|n| *n >= 0).map(Some).ok_or_else(|| ApiError::BadRequest("cursor is a whole number".into())),
    }
}

fn stored_item((entity_type, entity_id, hlc, state, encrypted, payload_json, _device, _seq, extra_json): StoredRow) -> Option<SyncItem> {
    let payload: Value = serde_json::from_str(&payload_json).ok()?;
    let extra: Map<String, Value> = serde_json::from_str(&extra_json).ok()?;
    Some(SyncItem { entity_type, entity_id, hlc, state: state as u8, encrypted: encrypted != 0, payload, extra })
}

/// Stores a batch of entities. Everything happens in one `BEGIN IMMEDIATE` transaction: the write
/// lock is taken before the first read, so the sequence numbers given out are strictly increasing
/// and a second writer waits instead of reading a row that is about to change.
///
/// The server cannot merge fields (a payload may be ciphertext). It only refuses to overwrite: an
/// item whose stored copy has a newer clock, or was changed by another device after the cursor the
/// pushing device says it has merged, comes back in `conflicts` with the stored copy. The device
/// merges and pushes again.
pub async fn push(State(state): State<AppState>, body: Bytes) -> Result<Response, ApiError> {
    if body.len() > SYNC_PUSH_MAX_BYTES {
        return Err(ApiError::TooLarge("A push batch is at most 1 MiB. Send smaller batches."));
    }
    let request: SyncPushRequest = serde_json::from_slice(&body).map_err(|e| ApiError::BadRequest(format!("Malformed push: {e}")))?;
    if request.schema_version != SCHEMA_VERSION {
        return Err(ApiError::BadRequest("Unknown schema version.".into()));
    }
    if request.device_id.is_empty() || request.device_id.len() > 128 || request.batch_id.is_empty() || request.batch_id.len() > 128 {
        return Err(ApiError::BadRequest("deviceId and batchId are required and short.".into()));
    }
    // A clock that is not a clock cannot even be named in `rejected`: the whole batch is malformed.
    if request.items.iter().any(|item| !is_hlc(&item.hlc)) {
        return Err(ApiError::BadRequest("Every item needs a valid hlc.".into()));
    }
    // A push that names no cursor has merged nothing: every row another device wrote is unseen by it.
    let base = parse_cursor(request.base_server_cursor.as_deref())?.unwrap_or(0);
    let now = state.now();

    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut seq: i64 = sqlx::query_scalar("SELECT CAST(value AS INTEGER) FROM sync_meta WHERE key = 'last_seq'").fetch_one(&mut *tx).await?;
    let first_seq = seq;
    let mut accepted = 0u32;
    let mut rejected: Vec<Rejected> = Vec::new();
    let mut conflicts: Vec<Conflict> = Vec::new();

    for item in request.items {
        let reject = |code: Reject, message: &str| Rejected { entity_type: item.entity_type.clone(), entity_id: item.entity_id.clone(), hlc: item.hlc.clone(), code: code.code().into(), message: message.into() };
        if let Err((code, message)) = item.validate() {
            rejected.push(reject(code, message));
            continue;
        }
        let Ok(payload_json) = serde_json::to_string(&item.payload) else {
            rejected.push(reject(Reject::Invalid, "payload could not be stored"));
            continue;
        };
        let Ok(extra_json) = serde_json::to_string(&item.extra) else {
            rejected.push(reject(Reject::Invalid, "item could not be stored"));
            continue;
        };
        let existing: Option<StoredRow> = sqlx::query_as(
            "SELECT entity_type, entity_id, hlc, state, encrypted, payload_json, device_id, server_seq, extra_json FROM sync_entities WHERE entity_type = ? AND entity_id = ?",
        )
        .bind(&item.entity_type)
        .bind(&item.entity_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(row) = existing {
            let unchanged = row.2 == item.hlc && row.3 == i64::from(item.state) && (row.4 != 0) == item.encrypted && row.5 == payload_json && row.8 == extra_json;
            if unchanged {
                accepted += 1; // already stored exactly so: nothing to write, no new sequence number
                continue;
            }
            let newer_on_server = row.2 > item.hlc;
            let unseen_change = row.7 > base && row.6 != request.device_id;
            if newer_on_server || unseen_change {
                let (entity_type, entity_id) = (row.0.clone(), row.1.clone());
                match stored_item(row) {
                    Some(server_item) => conflicts.push(Conflict { entity_type, entity_id, server_item }),
                    None => return Err(ApiError::Internal),
                }
                continue;
            }
        }
        seq += 1;
        sqlx::query(
            "INSERT INTO sync_entities (entity_type, entity_id, hlc, state, encrypted, payload_json, device_id, server_seq, updated_at, extra_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (entity_type, entity_id) DO UPDATE SET hlc = excluded.hlc, state = excluded.state, encrypted = excluded.encrypted, payload_json = excluded.payload_json, extra_json = excluded.extra_json, \
             device_id = excluded.device_id, server_seq = excluded.server_seq, updated_at = excluded.updated_at",
        )
        .bind(&item.entity_type)
        .bind(&item.entity_id)
        .bind(&item.hlc)
        .bind(i64::from(item.state))
        .bind(i64::from(item.encrypted))
        .bind(&payload_json)
        .bind(&request.device_id)
        .bind(seq)
        .bind(now)
        .bind(&extra_json)
        .execute(&mut *tx)
        .await?;
        accepted += 1;
    }
    if seq != first_seq {
        sqlx::query("UPDATE sync_meta SET value = ? WHERE key = 'last_seq'").bind(seq.to_string()).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(no_store(Json(SyncPushResponse { accepted, server_cursor: seq.to_string(), rejected, conflicts })))
}

#[derive(Deserialize)]
pub struct PullQuery {
    cursor: Option<String>,
    limit: Option<i64>,
}

/// Everything stored after `cursor`, oldest change first, at most `limit` items.
pub async fn pull(State(state): State<AppState>, Query(query): Query<PullQuery>) -> Result<Response, ApiError> {
    let cursor = parse_cursor(query.cursor.as_deref())?.unwrap_or(0);
    let limit = query.limit.unwrap_or(SYNC_PULL_LIMIT_DEFAULT).clamp(1, SYNC_PULL_LIMIT_MAX);
    // One read transaction: the cursor read first and the rows belong to the same snapshot.
    let mut tx = state.pool.begin().await?;
    let last_seq: i64 = sqlx::query_scalar("SELECT CAST(value AS INTEGER) FROM sync_meta WHERE key = 'last_seq'").fetch_one(&mut *tx).await?;
    let store_id: Option<String> = sqlx::query_scalar("SELECT value FROM sync_meta WHERE key = 'store_id'").fetch_optional(&mut *tx).await?;
    let rows: Vec<StoredRow> = sqlx::query_as(
        "SELECT entity_type, entity_id, hlc, state, encrypted, payload_json, device_id, server_seq, extra_json FROM sync_entities WHERE server_seq > ? ORDER BY server_seq LIMIT ?",
    )
    .bind(cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let has_more = rows.len() as i64 > limit;
    let page: Vec<StoredRow> = rows.into_iter().take(limit as usize).collect();
    // With more to come, the cursor is the last item handed out; otherwise it is the newest change.
    let server_cursor = if has_more { page.last().map(|r| r.7).unwrap_or(cursor) } else { last_seq };
    let items: Vec<SyncItem> = page.into_iter().filter_map(stored_item).collect();
    Ok(no_store(Json(SyncPullResponse { schema_version: SCHEMA_VERSION, server_cursor: server_cursor.to_string(), has_more, is_empty_store: last_seq == 0, store_id, items, extra: Map::new() })))
}
