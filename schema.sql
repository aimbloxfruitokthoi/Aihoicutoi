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
