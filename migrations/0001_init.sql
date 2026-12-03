-- Share links. A link is usable while status = 'open' and it hasn't passed expires_at.
CREATE TABLE links (
  id             TEXT PRIMARY KEY,           -- unguessable token used in the share URL
  label          TEXT NOT NULL DEFAULT '',
  prefix         TEXT NOT NULL,              -- R2 key prefix for this drop's files
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'revoked')),
  created_at     INTEGER NOT NULL,           -- unix ms
  expires_at     INTEGER,                    -- unix ms, NULL = no time limit
  max_bytes      INTEGER,                    -- total upload cap, NULL = no cap
  submitted_at   INTEGER,
  submitter_name TEXT,
  message        TEXT
);

CREATE TABLE files (
  id           TEXT PRIMARY KEY,
  link_id      TEXT NOT NULL REFERENCES links(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key          TEXT NOT NULL,                -- R2 object key
  size         INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  upload_id    TEXT NOT NULL,                -- R2 multipart upload id
  part_size    INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'complete')),
  created_at   INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX files_by_link ON files(link_id);
CREATE UNIQUE INDEX files_unique_key ON files(key);
