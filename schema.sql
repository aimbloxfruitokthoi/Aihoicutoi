CREATE TABLE IF NOT EXISTS scripts (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'lua',
  content TEXT NOT NULL,
  access_token TEXT,
  views INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  owner TEXT,
  last_ping INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS webhooks (owner TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_scripts_owner ON scripts(owner);
CREATE TABLE IF NOT EXISTS script_parts (script_id TEXT NOT NULL, n INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (script_id, n));
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY,
  script_id TEXT NOT NULL,
  value TEXT NOT NULL UNIQUE,
  note TEXT,
  visitor TEXT,
  max_uses INTEGER NOT NULL DEFAULT 0,
  uses INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_keys_script ON keys(script_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_keys_visitor ON keys(script_id, visitor);
CREATE TABLE IF NOT EXISTS shortlinks (
  code TEXT PRIMARY KEY,
  target TEXT NOT NULL,
  wait_seconds INTEGER NOT NULL DEFAULT 6,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
