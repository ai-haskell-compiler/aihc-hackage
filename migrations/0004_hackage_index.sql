CREATE TABLE hackage_cabal (
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  revision INTEGER NOT NULL,
  index_offset INTEGER NOT NULL UNIQUE,
  uploaded_at INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  cabal BLOB NOT NULL,
  PRIMARY KEY (name, version, revision)
);
CREATE TABLE hackage_preferred (
  name TEXT PRIMARY KEY,
  ranges TEXT NOT NULL,
  index_offset INTEGER NOT NULL
);
CREATE TABLE hackage_index_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_offset INTEGER NOT NULL,
  index_length INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  synced_at INTEGER,
  lease_id TEXT,
  lease_until INTEGER
);
INSERT INTO hackage_index_state (id, next_offset, index_length, checked_at) VALUES (1, 0, 0, 0);
