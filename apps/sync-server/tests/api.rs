mod common;

use axum::body::Body;
use axum::http::StatusCode;
use common::*;
use serde_json::{json, Value};
use tabla_sync_server::config::{parse_token_hash, Config, ConfigError};
use tabla_sync_server::contracts::{is_hlc, EncryptedPayload, ShareBundle, SyncEnvelope, HTTP_BODY_LIMIT, SYNC_PUSH_MAX_BYTES};
use tabla_sync_server::rate_limit::RateLimiter;

// ------------------------------------------------------------------------------------------
// Golden fixtures: the same files pnpm test and swift test read
// ------------------------------------------------------------------------------------------

#[test]
fn golden_fixtures_round_trip_through_serde_unchanged() {
    let sync = fixture("golden-sync.json");
    let envelope: SyncEnvelope = serde_json::from_value(sync.clone()).expect("golden-sync parses");
    assert_eq!(serde_json::to_value(&envelope).unwrap(), sync);
    let SyncEnvelope::Push(push) = envelope else { panic!("the fixture is a push") };
    assert_eq!(push.base_server_cursor.as_deref(), Some("41"));
    assert_eq!(push.items.iter().map(|i| i.encrypted).collect::<Vec<_>>(), [false, true]);
    assert!(push.items.iter().all(|i| i.validate().is_ok()));
    // A field a newer client added inside a payload is kept.
    assert_eq!(push.items[0].payload["futureField"]["kept"], json!(true));

    let encrypted = fixture("golden-encrypted.json");
    let payload: EncryptedPayload = serde_json::from_value(encrypted.clone()).expect("golden-encrypted parses");
    assert!(payload.is_supported());
    assert_eq!(serde_json::to_value(&payload).unwrap(), encrypted);

    let share = fixture("golden-share.json");
    let bundle: ShareBundle = serde_json::from_value(share.clone()).expect("golden-share parses");
    assert_eq!(serde_json::to_value(&bundle).unwrap(), share);

    let vector = fixture("golden-encrypted.vector.json");
    let share_payload: EncryptedPayload = serde_json::from_value(vector["share"]["payload"].clone()).expect("share payload parses");
    assert!(share_payload.is_supported() && share_payload.kdf == "none" && share_payload.salt_b64.is_empty());
}

#[test]
fn an_envelope_this_build_does_not_know_is_refused() {
    let mut payload = fixture("golden-encrypted.json");
    payload["kdf"] = json!("scrypt");
    assert!(!serde_json::from_value::<EncryptedPayload>(payload).unwrap().is_supported());
    assert!(serde_json::from_value::<SyncEnvelope>(json!({ "kind": "wipe", "body": {} })).is_err());
}

#[test]
fn hlc_is_fixed_width_digits_hex_and_a_device() {
    assert!(is_hlc("1766000000000:0000:dev00001"));
    assert!(is_hlc("1766000000000:ffff:0000000z"));
    for bad in ["", "1766000000000:0000:dev0000", "1766000000000:000g:dev00001", "1766000000000:0000:DEV00001", "176600000000:00000:dev00001", "1766000000000-0000-dev00001", "1766000000000:0000:dev00001 "] {
        assert!(!is_hlc(bad), "{bad:?}");
    }
}

// ------------------------------------------------------------------------------------------
// Fail-closed start-up and the bearer token
// ------------------------------------------------------------------------------------------

#[test]
fn the_server_refuses_to_start_without_a_valid_token_hash() {
    let with = |hash: Option<&str>| Config::from_lookup(|key| if key == "TABLA_AUTH_TOKEN_HASH" { hash.map(str::to_owned) } else { None });
    assert_eq!(with(None).unwrap_err(), ConfigError::MissingTokenHash);
    assert_eq!(with(Some("")).unwrap_err(), ConfigError::MissingTokenHash);
    assert_eq!(with(Some("   ")).unwrap_err(), ConfigError::MissingTokenHash);
    let good = token_hash_hex(TOKEN);
    for bad in [&good[..63], &format!("{good}0"), &good.replace(&good[..1], "g"), "the-token-itself-pasted-by-mistake"] {
        assert_eq!(with(Some(bad)).unwrap_err(), ConfigError::MalformedTokenHash, "{bad}");
    }
    let config = with(Some(&good.to_uppercase())).expect("either case of hex is a digest");
    assert_eq!(hex::encode(config.token_hash), good);
    assert_eq!(parse_token_hash(&good).map(hex::encode), Some(good));
}

#[test]
fn the_binary_exits_non_zero_when_the_hash_is_missing_or_malformed() {
    let bin = env!("CARGO_BIN_EXE_tabla-sync-server");
    for hash in [None, Some("not-a-digest")] {
        let mut command = std::process::Command::new(bin);
        command.env_remove("TABLA_AUTH_TOKEN_HASH").env("DATABASE_URL", "sqlite::memory:").env("PORT", "1");
        if let Some(h) = hash {
            command.env("TABLA_AUTH_TOKEN_HASH", h);
        }
        let output = command.output().expect("the binary runs");
        assert_eq!(output.status.code(), Some(2), "{hash:?}");
        let said = String::from_utf8_lossy(&output.stdout).to_string() + &String::from_utf8_lossy(&output.stderr);
        assert!(said.contains("TABLA_AUTH_TOKEN_HASH"), "{said}");
    }
}

#[tokio::test]
async fn every_private_route_needs_the_bearer_token() {
    let server = Server::new().await;
    let routes = [("POST", "/api/v1/sync/push"), ("GET", "/api/v1/sync/pull"), ("POST", "/api/v1/shares"), ("GET", "/api/v1/shares"), ("DELETE", "/api/v1/shares/abc")];
    for (method, uri) in routes {
        for auth in [None, Some("Bearer wrong-token"), Some("Bearer "), Some(TOKEN), Some("Basic dGVzdA==")] {
            let mut request = anonymous(method, uri);
            if let Some(value) = auth {
                request = request.header("authorization", value);
            }
            let response = server.send(request.body(Body::from("{}")).unwrap()).await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{method} {uri} {auth:?}");
            assert_eq!(response.headers()["www-authenticate"], "Bearer");
        }
    }
    let (status, _) = server.json(authed("GET", "/api/v1/sync/pull").body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let (status, health) = server.json(anonymous("GET", "/healthz").body(Body::empty()).unwrap()).await;
    assert_eq!((status, health), (StatusCode::OK, json!({ "ok": true, "schemaVersion": 1 })));
}

// ------------------------------------------------------------------------------------------
// Sync: push, pull, conflicts
// ------------------------------------------------------------------------------------------

#[tokio::test]
async fn an_empty_server_says_so_and_a_push_comes_back_in_a_pull() {
    let server = Server::new().await;
    let mut empty = server.pull("0", None).await;
    // The database names itself, the same way on every answer, and two databases differently.
    let store_id = empty.as_object_mut().unwrap().remove("storeId").expect("a store id");
    assert_eq!(store_id.as_str().unwrap().len(), 32);
    assert_eq!(server.pull("0", None).await["storeId"], store_id);
    assert_ne!(Server::new().await.pull("0", None).await["storeId"], store_id);
    assert_eq!(empty, json!({ "schemaVersion": 1, "serverCursor": "0", "hasMore": false, "isEmptyStore": true, "items": [] }));

    let items = vec![tab("T1", &hlc(START_MS, "dev0000a"), "One"), tab("T2", &hlc(START_MS + 1, "dev0000a"), "Two"), fixture("golden-sync.json")["body"]["items"][1].clone()];
    let (status, pushed) = server.push("device-a", Some("0"), items.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pushed, json!({ "accepted": 3, "serverCursor": "3", "rejected": [], "conflicts": [] }));

    let pulled = server.pull("0", None).await;
    assert_eq!(pulled["items"], json!(items), "what was pushed is what comes back, encrypted items untouched");
    assert_eq!((pulled["serverCursor"].clone(), pulled["hasMore"].clone(), pulled["isEmptyStore"].clone()), (json!("3"), json!(false), json!(false)));
    // Nothing after the cursor: an empty page, and the cursor stays.
    let later = server.pull("3", None).await;
    assert_eq!((later["items"].clone(), later["serverCursor"].clone()), (json!([]), json!("3")));
}

#[tokio::test]
async fn a_pull_pages_in_change_order_without_gaps_or_repeats() {
    let server = Server::new().await;
    let items: Vec<Value> = (0..7).map(|i| tab(&format!("T{i}"), &hlc(START_MS + i, "dev0000a"), "t")).collect();
    server.push("device-a", Some("0"), items).await;
    // T2 changes again: it moves to the end of the change order.
    server.push("device-a", Some("7"), vec![tab("T2", &hlc(START_MS + 50, "dev0000a"), "again")]).await;
    let mut cursor = "0".to_owned();
    let mut seen: Vec<String> = Vec::new();
    loop {
        let page = server.pull(&cursor, Some(3)).await;
        seen.extend(page["items"].as_array().unwrap().iter().map(|i| i["entityId"].as_str().unwrap().to_owned()));
        cursor = page["serverCursor"].as_str().unwrap().to_owned();
        if !page["hasMore"].as_bool().unwrap() {
            break;
        }
    }
    assert_eq!(seen, ["T0", "T1", "T3", "T4", "T5", "T6", "T2"]);
    assert_eq!(cursor, "8");
}

#[tokio::test]
async fn a_push_that_has_not_seen_another_devices_change_gets_it_back_as_a_conflict() {
    let server = Server::new().await;
    server.push("device-a", Some("0"), vec![tab("T1", &hlc(START_MS, "dev0000a"), "from A")]).await;
    // B has merged nothing yet (cursor 0) and pushes its own, newer edit of the same tab.
    let (_, refused) = server.push("device-b", Some("0"), vec![tab("T1", &hlc(START_MS + 10, "dev0000b"), "from B")]).await;
    assert_eq!(refused["accepted"], json!(0));
    assert_eq!(refused["conflicts"][0]["serverItem"], tab("T1", &hlc(START_MS, "dev0000a"), "from A"));
    assert_eq!(server.pull("0", None).await["items"][0]["payload"]["title"], json!("from A"), "nothing was overwritten");
    // Once B says it has merged change 1, the same push goes through.
    let (_, taken) = server.push("device-b", Some("1"), vec![tab("T1", &hlc(START_MS + 10, "dev0000b"), "merged")]).await;
    assert_eq!((taken["accepted"].clone(), taken["conflicts"].clone(), taken["serverCursor"].clone()), (json!(1), json!([]), json!("2")));
    // An older clock never replaces a newer one, whatever cursor is claimed.
    let (_, stale) = server.push("device-a", Some("2"), vec![tab("T1", &hlc(START_MS + 5, "dev0000a"), "stale")]).await;
    assert_eq!(stale["conflicts"][0]["serverItem"]["payload"]["title"], json!("merged"));
    // A device's own earlier write is never a conflict for itself, even with an old cursor.
    let (_, own) = server.push("device-b", Some("0"), vec![tab("T1", &hlc(START_MS + 20, "dev0000b"), "mine again")]).await;
    assert_eq!((own["accepted"].clone(), own["conflicts"].clone()), (json!(1), json!([])));
}

#[tokio::test]
async fn a_push_that_names_no_cursor_has_seen_nothing_and_cannot_overwrite_another_device() {
    let server = Server::new().await;
    server.push("device-a", Some("0"), vec![tab("T1", &hlc(START_MS, "dev0000a"), "from A")]).await;
    // A later clock is not enough: without a cursor, B has merged none of A's change.
    let (_, refused) = server.push("device-b", None, vec![tab("T1", &hlc(START_MS + 10, "dev0000b"), "from B")]).await;
    assert_eq!(refused["accepted"], json!(0));
    assert_eq!(refused["conflicts"][0]["serverItem"]["payload"]["title"], json!("from A"));
    assert_eq!(server.pull("0", None).await["items"][0]["payload"]["title"], json!("from A"));
    // A device's own rows, and rows nobody wrote yet, need no cursor.
    let (_, own) = server.push("device-a", None, vec![tab("T1", &hlc(START_MS + 20, "dev0000a"), "A again"), tab("T2", &hlc(START_MS, "dev0000a"), "new")]).await;
    assert_eq!((own["accepted"].clone(), own["conflicts"].clone()), (json!(2), json!([])));
}

#[tokio::test]
async fn a_field_a_newer_client_adds_beside_the_known_ones_comes_back_and_counts_as_a_change() {
    let server = Server::new().await;
    let mut item = tab("T1", &hlc(START_MS, "dev0000a"), "One");
    item["futureItemField"] = json!({ "kept": true });
    server.push("device-a", Some("0"), vec![item.clone()]).await;
    assert_eq!(server.pull("0", None).await["items"][0], item);
    // The same item with another value there is not "already stored": it is written again.
    item["futureItemField"] = json!({ "kept": "changed" });
    let (_, again) = server.push("device-a", Some("1"), vec![item.clone()]).await;
    assert_eq!(again["serverCursor"], json!("2"));
    assert_eq!(server.pull("1", None).await["items"][0], item);
    // And a conflict hands the stored copy back whole.
    let (_, refused) = server.push("device-b", Some("0"), vec![tab("T1", &hlc(START_MS + 1, "dev0000b"), "B")]).await;
    assert_eq!(refused["conflicts"][0]["serverItem"], item);
}

#[tokio::test]
async fn pushing_exactly_what_is_stored_writes_nothing_and_moves_no_cursor() {
    let server = Server::new().await;
    let item = tab("T1", &hlc(START_MS, "dev0000a"), "One");
    server.push("device-a", Some("0"), vec![item.clone()]).await;
    let (_, again) = server.push("device-b", Some("0"), vec![item.clone()]).await;
    assert_eq!(again, json!({ "accepted": 1, "serverCursor": "1", "rejected": [], "conflicts": [] }));
    // Same clock, other content (a merge that kept the newest clock): stored, with a new number.
    let mut merged = item;
    merged["payload"]["title"] = json!("One, merged");
    let (_, changed) = server.push("device-a", Some("1"), vec![merged]).await;
    assert_eq!(changed["serverCursor"], json!("2"));
}

#[tokio::test]
async fn items_the_server_cannot_store_are_rejected_one_by_one_and_the_rest_is_kept() {
    let server = Server::new().await;
    let clock = hlc(START_MS, "dev0000a");
    let mut unknown_type = tab("T1", &clock, "x");
    unknown_type["entityType"] = json!("bookmark");
    let mut bad_state = tab("T2", &clock, "x");
    bad_state["state"] = json!(7);
    let mut bad_envelope = tab("T3", &clock, "x");
    bad_envelope["encrypted"] = json!(true);
    let mut not_an_object = tab("T4", &clock, "x");
    not_an_object["payload"] = json!("text");
    let (status, body) = server.push("device-a", Some("0"), vec![unknown_type, bad_state, bad_envelope, not_an_object, tab("T5", &clock, "good")]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["accepted"], json!(1));
    let codes: Vec<(&str, &str)> = body["rejected"].as_array().unwrap().iter().map(|r| (r["entityId"].as_str().unwrap(), r["code"].as_str().unwrap())).collect();
    assert_eq!(codes, [("T1", "invalid"), ("T2", "invalid"), ("T3", "schema"), ("T4", "schema")]);
    assert_eq!(server.pull("0", None).await["items"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_malformed_push_is_a_bad_request_and_stores_nothing() {
    let server = Server::new().await;
    let good = tab("T1", &hlc(START_MS, "dev0000a"), "x");
    let mut bad_clock = good.clone();
    bad_clock["hlc"] = json!("yesterday");
    let cases = [
        json!({ "schemaVersion": 2, "deviceId": "d", "batchId": "b", "items": [good] }),
        json!({ "schemaVersion": 1, "deviceId": "", "batchId": "b", "items": [good] }),
        json!({ "schemaVersion": 1, "deviceId": "d", "batchId": "", "items": [good] }),
        json!({ "schemaVersion": 1, "deviceId": "d", "batchId": "b", "items": [good, bad_clock] }),
        json!({ "schemaVersion": 1, "deviceId": "d", "batchId": "b", "baseServerCursor": "-1", "items": [good] }),
        json!({ "schemaVersion": 1, "deviceId": "d", "batchId": "b" }),
        json!("not an object"),
    ];
    for body in cases {
        let (status, answer) = server.json(authed("POST", "/api/v1/sync/push").body(Body::from(body.to_string())).unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} -> {answer}");
    }
    assert_eq!(server.pull("0", None).await["isEmptyStore"], json!(true));
    let (status, _) = server.json(authed("GET", "/api/v1/sync/pull?cursor=abc").body(Body::empty()).unwrap()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn body_limits_are_one_mebibyte_for_a_batch_and_six_for_an_upload() {
    let server = Server::new().await;
    let batch = |title_len: usize| json!({ "schemaVersion": 1, "deviceId": "d", "batchId": "b", "items": [tab("T1", &hlc(START_MS, "dev0000a"), &"x".repeat(title_len))] }).to_string();
    assert!(batch(SYNC_PUSH_MAX_BYTES - 2_000).len() <= SYNC_PUSH_MAX_BYTES);
    let (status, _) = server.json(authed("POST", "/api/v1/sync/push").body(Body::from(batch(SYNC_PUSH_MAX_BYTES - 2_000))).unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = server.json(authed("POST", "/api/v1/sync/push").body(Body::from(batch(SYNC_PUSH_MAX_BYTES + 1))).unwrap()).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    let share = |ct_len: usize| {
        let mut payload = fixture("golden-encrypted.vector.json")["share"]["payload"].clone();
        payload["ctB64"] = json!("A".repeat(ct_len));
        json!({ "shareId": "sh_golden_1", "ciphertext": payload }).to_string()
    };
    // Just under 5 MiB of encoded body (what the extension allows) is stored.
    let (status, _) = server.json(authed("POST", "/api/v1/shares").body(Body::from(share(5 * 1024 * 1024 - 1_000))).unwrap()).await;
    assert_eq!(status, StatusCode::CREATED);
    // Over 6 MiB is refused before it is parsed, with and without a Content-Length.
    let big = share(HTTP_BODY_LIMIT + 1);
    let response = server.send(authed("POST", "/api/v1/shares").header("content-length", big.len()).body(Body::from(big.clone())).unwrap()).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let response = server.send(authed("POST", "/api/v1/shares").body(Body::from(big)).unwrap()).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // A route that takes a small body keeps the small limit.
    let response = server.send(anonymous("POST", "/s/abc/unlock").body(Body::from(json!({ "passcode": "p".repeat(SYNC_PUSH_MAX_BYTES + 10) }).to_string())).unwrap()).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_pushes_get_strictly_increasing_numbers_with_none_lost() {
    let path = std::env::temp_dir().join(format!("tabla-sync-test-{}-{}.db", std::process::id(), START_MS));
    let _ = std::fs::remove_file(&path);
    let server = std::sync::Arc::new(Server::with_database(&format!("sqlite://{}", path.display())).await);
    let mut tasks = Vec::new();
    for device in 0..8 {
        let server = server.clone();
        tasks.push(tokio::spawn(async move {
            for n in 0..10 {
                let (status, body) = server.push(&format!("device-{device}"), None, vec![tab(&format!("T{device}-{n}"), &hlc(START_MS + n, "dev0000a"), "t")]).await;
                assert_eq!(status, StatusCode::OK, "{body}");
            }
        }));
    }
    for task in tasks {
        task.await.expect("push task");
    }
    let rows: Vec<(i64,)> = sqlx::query_as("SELECT server_seq FROM sync_entities ORDER BY server_seq").fetch_all(&server.state.pool).await.unwrap();
    assert_eq!(rows.iter().map(|r| r.0).collect::<Vec<_>>(), (1..=80).collect::<Vec<i64>>());
    let mode: (String,) = sqlx::query_as("PRAGMA journal_mode").fetch_one(&server.state.pool).await.unwrap();
    assert_eq!(mode.0, "wal");
    assert_eq!(server.pull("0", Some(1000)).await["serverCursor"], json!("80"));
    server.state.pool.close().await;
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
}

// ------------------------------------------------------------------------------------------
// Shares: ciphertext only, expiry, revoke, passcode, rate limit
// ------------------------------------------------------------------------------------------

#[tokio::test]
async fn a_share_is_stored_as_sent_listed_without_its_ciphertext_and_read_by_token() {
    let server = Server::new().await;
    let ciphertext = fixture("golden-encrypted.vector.json")["share"]["payload"].clone();
    let (status, created) = server.json(authed("POST", "/api/v1/shares").body(Body::from(json!({ "shareId": "sh_golden_1", "ciphertext": ciphertext }).to_string())).unwrap()).await;
    assert_eq!(status, StatusCode::CREATED);
    let token = created["token"].as_str().unwrap().to_owned();
    assert_eq!(token.len(), 22, "128 random bits, base64url");
    assert_eq!(created["url"], json!(format!("https://tabla.example.com/s/{token}")));
    assert_eq!(created["expiresAt"], json!(START_MS + 30 * 86_400_000_i64), "30 days unless asked otherwise");
    assert_eq!(created["hasPasscode"], json!(false));

    let (_, listed) = server.json(authed("GET", "/api/v1/shares").body(Body::empty()).unwrap()).await;
    assert_eq!(listed, json!({ "shares": [{ "token": token, "shareId": "sh_golden_1", "createdAt": START_MS, "expiresAt": START_MS + 30 * 86_400_000_i64, "hasPasscode": false }] }));

    let response = server.send(anonymous("GET", &format!("/api/v1/public/shares/{token}")).body(Body::empty()).unwrap()).await;
    assert_eq!(response.headers()["cache-control"], "no-store");
    let public: Value = serde_json::from_str(&body_text(response).await).unwrap();
    assert_eq!(public, json!({ "locked": false, "shareId": "sh_golden_1", "ciphertext": ciphertext, "createdAt": START_MS, "expiresAt": START_MS + 30 * 86_400_000_i64 }));

    // What the database holds is the ciphertext the client made: none of the plaintext behind it.
    let (stored,): (String,) = sqlx::query_as("SELECT ciphertext_json FROM shares WHERE token = ?").bind(&token).fetch_one(&server.state.pool).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), ciphertext);
    let plaintext = fixture("golden-share.json");
    for secret in [plaintext["title"].as_str().unwrap(), plaintext["spaces"][0]["tabs"][0]["url"].as_str().unwrap(), fixture("golden-encrypted.vector.json")["share"]["keyB64Url"].as_str().unwrap()] {
        assert!(!stored.contains(secret), "{secret} must not be stored");
    }
}

#[tokio::test]
async fn a_share_must_be_bound_ciphertext_with_a_sane_expiry() {
    let server = Server::new().await;
    let good = fixture("golden-encrypted.vector.json")["share"]["payload"].clone();
    let with = |change: &dyn Fn(&mut Value)| {
        let mut body = json!({ "shareId": "sh_golden_1", "ciphertext": good });
        change(&mut body);
        body
    };
    let bad = [
        with(&|b| b["shareId"] = json!("sh other")),
        with(&|b| b["shareId"] = json!("sh_other")), // the ciphertext is bound to another id
        with(&|b| b["ciphertext"]["kdf"] = json!("PBKDF2-SHA256")),
        with(&|b| b["ciphertext"]["alg"] = json!("AES-128-GCM")),
        with(&|b| b["ciphertext"]["ctB64"] = json!("")),
        with(&|b| b["ciphertext"] = json!({ "title": "plaintext", "tabs": [] })),
        with(&|b| b["expiresInDays"] = json!(0)),
        with(&|b| b["expiresInDays"] = json!(366)),
        with(&|b| b["passcode"] = json!("")),
    ];
    for body in bad {
        let (status, answer) = server.json(authed("POST", "/api/v1/shares").body(Body::from(body.to_string())).unwrap()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body} -> {answer}");
    }
    let (_, listed) = server.json(authed("GET", "/api/v1/shares").body(Body::empty()).unwrap()).await;
    assert_eq!(listed["shares"], json!([]));
}

#[tokio::test]
async fn a_share_expires_with_410_and_a_revoked_or_unknown_one_is_404() {
    let server = Server::new().await;
    let week = server.share(json!({ "expiresInDays": 7 })).await;
    let forever = server.share(json!({ "expiresInDays": null })).await;
    let status = |token: String| {
        let server = &server;
        async move { server.send(anonymous("GET", &format!("/api/v1/public/shares/{token}")).body(Body::empty()).unwrap()).await.status() }
    };
    server.advance(7 * 86_400_000 - 1);
    assert_eq!(status(week.clone()).await, StatusCode::OK);
    server.advance(1);
    assert_eq!(status(week.clone()).await, StatusCode::GONE);
    assert_eq!(server.unlock(&week, "x", Some("203.0.113.9"), None).await.status(), StatusCode::GONE);
    // Asking for an expired link is enough to drop its data: no owner has listed links since.
    let (dropped,): (String,) = sqlx::query_as("SELECT ciphertext_json FROM shares WHERE token = ?").bind(&week).fetch_one(&server.state.pool).await.unwrap();
    assert_eq!(dropped, "");
    server.advance(400 * 86_400_000);
    assert_eq!(status(forever.clone()).await, StatusCode::OK, "a link made with no expiry stays");
    // Listing drops the data of what has expired; the row stays so the page can say why.
    server.json(authed("GET", "/api/v1/shares").body(Body::empty()).unwrap()).await;
    let (kept,): (String,) = sqlx::query_as("SELECT ciphertext_json FROM shares WHERE token = ?").bind(&week).fetch_one(&server.state.pool).await.unwrap();
    assert_eq!(kept, "");

    let (revoked, body) = server.json(authed("DELETE", &format!("/api/v1/shares/{forever}")).body(Body::empty()).unwrap()).await;
    assert_eq!((revoked, body), (StatusCode::OK, json!({ "revoked": true })));
    assert_eq!(status(forever.clone()).await, StatusCode::NOT_FOUND);
    let (gone,): (String,) = sqlx::query_as("SELECT ciphertext_json FROM shares WHERE token = ?").bind(&forever).fetch_one(&server.state.pool).await.unwrap();
    assert_eq!(gone, "", "revoking drops the ciphertext");
    let (again, _) = server.json(authed("DELETE", &format!("/api/v1/shares/{forever}")).body(Body::empty()).unwrap()).await;
    assert_eq!(again, StatusCode::NOT_FOUND);
    assert_eq!(status("never-made".into()).await, StatusCode::NOT_FOUND);
    assert_eq!(status("bad token!".replace(' ', "%20")).await, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_passcode_share_gives_its_ciphertext_only_to_the_right_passcode() {
    let server = Server::new().await;
    let token = server.share(json!({ "passcode": "open sesame" })).await;
    let (hash,): (Option<String>,) = sqlx::query_as("SELECT passcode_hash FROM shares WHERE token = ?").bind(&token).fetch_one(&server.state.pool).await.unwrap();
    let hash = hash.expect("a hash is stored");
    assert!(hash.starts_with("$argon2id$") && !hash.contains("open sesame"));

    let (status, locked) = server.json(anonymous("GET", &format!("/api/v1/public/shares/{token}")).body(Body::empty()).unwrap()).await;
    assert_eq!((status, locked), (StatusCode::OK, json!({ "locked": true, "expiresAt": START_MS + 30 * 86_400_000_i64 })), "no ciphertext while locked");

    let wrong = server.unlock(&token, "open says me", Some("203.0.113.9"), None).await;
    assert_eq!(wrong.status(), StatusCode::FORBIDDEN);
    assert!(!body_text(wrong).await.contains("ctB64"));
    let right = server.unlock(&token, "open sesame", Some("203.0.113.9"), None).await;
    assert_eq!(right.status(), StatusCode::OK);
    let opened: Value = serde_json::from_str(&body_text(right).await).unwrap();
    assert_eq!(opened["ciphertext"], fixture("golden-encrypted.vector.json")["share"]["payload"]);
    assert_eq!(opened["locked"], json!(false));
}

#[tokio::test]
async fn passcode_tries_are_limited_per_address_and_share_not_per_share() {
    let server = Server::new().await;
    let token = server.share(json!({ "passcode": "open sesame" })).await;
    let other = server.share(json!({ "passcode": "open sesame" })).await;
    for n in 1..=5 {
        assert_eq!(server.unlock(&token, "guess", Some("203.0.113.1"), None).await.status(), StatusCode::FORBIDDEN, "try {n}");
    }
    let sixth = server.unlock(&token, "open sesame", Some("203.0.113.1"), None).await;
    assert_eq!(sixth.status(), StatusCode::TOO_MANY_REQUESTS, "even the right passcode waits");
    assert_eq!(sixth.headers()["retry-after"], "600");
    assert!(body_text(sixth).await.contains("\"retryAfterSeconds\":600"));
    // Another address has its own five tries on the same share.
    assert_eq!(server.unlock(&token, "open sesame", Some("203.0.113.2"), None).await.status(), StatusCode::OK);
    // And the first address is not limited on another share.
    assert_eq!(server.unlock(&other, "guess", Some("203.0.113.1"), None).await.status(), StatusCode::FORBIDDEN);
    // The wait counts down, and ends when the ten minutes are over.
    server.advance(599_000);
    let waiting = server.unlock(&token, "open sesame", Some("203.0.113.1"), None).await;
    assert_eq!((waiting.status(), waiting.headers()["retry-after"].to_str().unwrap().to_owned()), (StatusCode::TOO_MANY_REQUESTS, "1".to_owned()));
    server.advance(1_000);
    assert_eq!(server.unlock(&token, "open sesame", Some("203.0.113.1"), None).await.status(), StatusCode::OK);
}

#[tokio::test]
async fn without_x_real_ip_the_socket_peer_is_the_address() {
    let server = Server::new().await;
    let token = server.share(json!({ "passcode": "open sesame" })).await;
    for _ in 0..5 {
        assert_eq!(server.unlock(&token, "guess", None, Some("198.51.100.7:40000")).await.status(), StatusCode::FORBIDDEN);
    }
    // The same peer on another port is the same address; another peer is not.
    assert_eq!(server.unlock(&token, "guess", None, Some("198.51.100.7:40001")).await.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(server.unlock(&token, "guess", None, Some("198.51.100.8:40000")).await.status(), StatusCode::FORBIDDEN);
    // The header wins over the peer (nginx sets it), and an empty header does not.
    assert_eq!(server.unlock(&token, "guess", Some("203.0.113.5"), Some("198.51.100.7:40000")).await.status(), StatusCode::FORBIDDEN);
    assert_eq!(server.unlock(&token, "guess", Some(" "), Some("198.51.100.7:40000")).await.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[test]
fn the_limiter_forgets_closed_windows_and_never_grows_past_its_cap() {
    let limiter = RateLimiter::new(2, 1_000, 4);
    let key = |n: u32| (format!("203.0.113.{n}"), "tok".to_owned());
    assert_eq!(limiter.check(key(1), 0), Ok(()));
    assert_eq!(limiter.check(key(1), 10), Ok(()));
    assert_eq!(limiter.check(key(1), 20), Err(1));
    assert_eq!(limiter.check(key(1), 1_000), Ok(()), "a new window opens when the old one closes");
    for n in 2..=4 {
        assert_eq!(limiter.check(key(n), 1_500), Ok(()));
    }
    assert_eq!(limiter.len(), 4);
    // Full of live windows: a new key waits until the oldest closes, and no live count is dropped
    // to make room (that would hand whoever used it up a fresh set of tries).
    assert_eq!(limiter.check(key(1), 1_550), Ok(()));
    assert_eq!(limiter.check(key(1), 1_560), Err(1), "key 1 has used its two tries in this window");
    assert_eq!(limiter.check(key(5), 1_600), Err(1));
    assert_eq!(limiter.check(key(1), 1_610), Err(1), "its count survived the full table");
    assert_eq!(limiter.len(), 4);
    // Later, closed windows are simply dropped.
    assert_eq!(limiter.check(key(6), 9_000), Ok(()));
    assert_eq!(limiter.check(key(7), 9_000), Ok(()));
    assert!(limiter.len() <= 4);
}

#[test]
fn the_limiter_caps_open_keys_per_address_without_blocking_other_addresses() {
    let limiter = RateLimiter::new(5, 1_000, 10).with_max_keys_per_ip(2);
    let key = |ip: &str, tok: &str| (ip.to_owned(), tok.to_owned());
    assert_eq!(limiter.check(key("203.0.113.1", "tok1"), 0), Ok(()));
    assert_eq!(limiter.check(key("203.0.113.1", "tok2"), 10), Ok(()));
    // Address 1 hit its per-IP cap; a new token waits without evicting open windows.
    assert_eq!(limiter.check(key("203.0.113.1", "tok3"), 20), Err(1));
    // Address 1 can still hit its already-open key, and address 2 can open its own keys.
    assert_eq!(limiter.check(key("203.0.113.1", "tok1"), 30), Ok(()));
    assert_eq!(limiter.check(key("203.0.113.2", "tok3"), 40), Ok(()));
    // Once address 1's oldest window expires, it frees a slot.
    assert_eq!(limiter.check(key("203.0.113.1", "tok3"), 1_000), Ok(()));
}

#[test]
fn config_rejects_public_base_urls_without_a_host_or_with_a_query() {
    let good_hash = token_hash_hex(TOKEN);
    for bad in ["https://", "https://?bad", "http:///path", "ftp://example.com", "https://example.com?x=1", "not-a-url"] {
        let err = Config::from_lookup(|key| match key {
            "TABLA_AUTH_TOKEN_HASH" => Some(good_hash.clone()),
            "PUBLIC_BASE_URL" => Some(bad.to_owned()),
            _ => None,
        })
        .unwrap_err();
        assert!(matches!(err, ConfigError::BadBaseUrl(_)), "{bad}: {err:?}");
    }
    let ok = Config::from_lookup(|key| match key {
        "TABLA_AUTH_TOKEN_HASH" => Some(good_hash.clone()),
        "PUBLIC_BASE_URL" => Some("https://tabla.example.com/".to_owned()),
        _ => None,
    })
    .expect("valid base url");
    assert_eq!(ok.public_base_url, "https://tabla.example.com");
}

// ------------------------------------------------------------------------------------------
// The public surface
// ------------------------------------------------------------------------------------------

#[tokio::test]
async fn private_sync_data_cannot_be_reached_through_any_public_route() {
    let server = Server::new().await;
    server.push("device-a", Some("0"), vec![tab("PRIVATE1", &hlc(START_MS, "dev0000a"), "Private title")]).await;
    for uri in ["/api/v1/public/shares/PRIVATE1", "/api/v1/public/shares/tab", "/s/PRIVATE1", "/s/assets/share.js", "/s/assets/share.css", "/", "/healthz"] {
        let response = server.send(anonymous("GET", uri).body(Body::empty()).unwrap()).await;
        let text = body_text(response).await;
        assert!(!text.contains("Private title") && !text.contains("example.com/PRIVATE1"), "{uri}");
    }
    assert_eq!(server.unlock("PRIVATE1", "x", Some("203.0.113.9"), None).await.status(), StatusCode::NOT_FOUND);
    for (method, uri) in [("GET", "/api/v1/sync/pull"), ("GET", "/api/v1/public/sync/pull"), ("GET", "/api/v1/public/shares"), ("GET", "/s/"), ("GET", "/api/v1/sync_entities")] {
        let status = server.send(anonymous(method, uri).body(Body::empty()).unwrap()).await.status();
        assert!(status == StatusCode::UNAUTHORIZED || status == StatusCode::NOT_FOUND, "{uri}: {status}");
    }
}

#[tokio::test]
async fn the_share_page_is_static_strict_and_says_nothing_about_the_share() {
    let server = Server::new().await;
    let token = server.share(json!({})).await;
    let page = server.send(anonymous("GET", &format!("/s/{token}")).body(Body::empty()).unwrap()).await;
    assert_eq!(page.status(), StatusCode::OK);
    let headers = page.headers().clone();
    assert_eq!(headers["cache-control"], "no-transform, private");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["referrer-policy"], "no-referrer");
    let csp = headers["content-security-policy"].to_str().unwrap();
    for part in ["default-src 'self'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "frame-ancestors 'none'"] {
        assert!(csp.contains(part), "{part}");
    }
    assert!(!csp.contains("unsafe-inline") && !csp.contains("http"), "{csp}");
    let html = body_text(page).await;
    // The same bytes whatever the token, known or not: the server renders nothing of the share.
    let unknown = body_text(server.send(anonymous("GET", "/s/never-made").body(Body::empty()).unwrap()).await).await;
    assert_eq!(html, unknown);
    assert!(html.contains(r#"<meta property="og:title" content="A shared space on Tabla">"#));
    assert!(!html.contains(&token) && !html.contains("sh_golden_1"));
    // No inline script or style, and nothing loaded from another origin.
    assert!(!html.contains("<style") && !html.contains(" style=") && !html.contains(" onclick="));
    for (open, _) in html.match_indices("<script") {
        assert!(html[open..].starts_with(r#"<script src="/s/assets/share.js"></script>"#));
    }
    assert!(!html.contains("src=\"http") && !html.contains("href=\"http"));

    for (uri, kind) in [("/s/assets/share.js", "text/javascript"), ("/s/assets/share.css", "text/css")] {
        let asset = server.send(anonymous("GET", uri).body(Body::empty()).unwrap()).await;
        assert_eq!(asset.status(), StatusCode::OK);
        assert!(asset.headers()["content-type"].to_str().unwrap().starts_with(kind));
        assert_eq!(asset.headers()["cache-control"], "no-transform, public, max-age=300");
    }
    let js = body_text(server.send(anonymous("GET", "/s/assets/share.js").body(Body::empty()).unwrap()).await).await;
    // The key is read from the fragment and used only to decrypt: it is never put into a request.
    assert!(js.contains("location.hash") && js.contains("crypto.subtle.decrypt"));
    assert!(!js.contains("eval(") && !js.contains("document.write"));
    // The page is redrawn when something happened, never on a timer: a timed redraw takes the
    // keyboard focus off the button a person is on. The only timers are the passcode countdown,
    // the import time-out and focusing the passcode field.
    assert!(!js.contains("EXTENSION_WAIT"), "no speculative redraw while waiting for the extension");
    assert_eq!(server.send(anonymous("GET", "/s/bad%20token").body(Body::empty()).unwrap()).await.status(), StatusCode::NOT_FOUND);
}
