-- Tabla sync and share server, schema 1.

-- `last_seq`: the cursor of the newest change. Raised inside the same write transaction as the
-- change itself, so two devices can never be given the same number.
CREATE TABLE sync_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO sync_meta (key, value) VALUES ('last_seq', '0');
-- Which database this is. A client that sees another id knows the data it synced with is gone,
-- even if a new database has since been filled up to the same sequence number.
INSERT INTO sync_meta (key, value) VALUES ('store_id', lower(hex(randomblob(16))));

-- One row per entity, replaced on every accepted push. `payload_json` is the client's payload as
-- sent: readable fields, or an EncryptedPayloadV1 when the client encrypts (`encrypted` = 1).
CREATE TABLE sync_entities (
  entity_type  TEXT    NOT NULL,
  entity_id    TEXT    NOT NULL,
  hlc          TEXT    NOT NULL,
  state        INTEGER NOT NULL,
  encrypted    INTEGER NOT NULL,
  payload_json TEXT    NOT NULL,
  -- Fields a newer client put beside the known ones, kept so they come back as sent.
  extra_json   TEXT    NOT NULL DEFAULT '{}',
  device_id    TEXT    NOT NULL,
  server_seq   INTEGER NOT NULL UNIQUE,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX idx_sync_entities_seq ON sync_entities (server_seq);

-- A share is ciphertext only: the key stays in the link's fragment and never reaches this table.
-- `ciphertext_json` is emptied when the link is revoked or has expired.
CREATE TABLE shares (
  token           TEXT PRIMARY KEY,
  share_id        TEXT    NOT NULL,
  ciphertext_json TEXT    NOT NULL,
  passcode_hash   TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER,
  revoked_at      INTEGER
);
