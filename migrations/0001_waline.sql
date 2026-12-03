-- Waline's tables (its SQLite/MySQL schema), plus the passkey table and a stored region per comment.
-- Dates are UTC 'YYYY-MM-DD HH:MM:SS' text, as TiDB answered them.

CREATE TABLE IF NOT EXISTS wl_Comment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER DEFAULT NULL,
  comment TEXT,
  insertedAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now')),
  ip TEXT DEFAULT '',
  link TEXT DEFAULT NULL,
  mail TEXT DEFAULT NULL,
  nick TEXT DEFAULT NULL,
  pid INTEGER DEFAULT NULL,
  rid INTEGER DEFAULT NULL,
  sticky INTEGER DEFAULT NULL,
  status TEXT NOT NULL DEFAULT '',
  "like" INTEGER DEFAULT NULL,
  ua TEXT,
  url TEXT DEFAULT NULL,
  addr TEXT NOT NULL DEFAULT '',
  createdAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now')),
  updatedAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_comment_url ON wl_Comment (url);
CREATE INDEX IF NOT EXISTS idx_comment_user_id ON wl_Comment (user_id);
CREATE INDEX IF NOT EXISTS idx_comment_status ON wl_Comment (status);
CREATE INDEX IF NOT EXISTS idx_comment_pid_rid ON wl_Comment (pid, rid);
CREATE INDEX IF NOT EXISTS idx_comment_rid_url_status ON wl_Comment (rid, url, status);
CREATE INDEX IF NOT EXISTS idx_comment_inserted_at ON wl_Comment (insertedAt);
CREATE INDEX IF NOT EXISTS idx_comment_ip_inserted_at ON wl_Comment (ip, insertedAt);

CREATE TABLE IF NOT EXISTS wl_Counter (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time INTEGER DEFAULT NULL,
  reaction0 INTEGER DEFAULT NULL,
  reaction1 INTEGER DEFAULT NULL,
  reaction2 INTEGER DEFAULT NULL,
  reaction3 INTEGER DEFAULT NULL,
  reaction4 INTEGER DEFAULT NULL,
  reaction5 INTEGER DEFAULT NULL,
  reaction6 INTEGER DEFAULT NULL,
  reaction7 INTEGER DEFAULT NULL,
  reaction8 INTEGER DEFAULT NULL,
  url TEXT NOT NULL DEFAULT '',
  createdAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now')),
  updatedAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_counter_url ON wl_Counter (url);

CREATE TABLE IF NOT EXISTS wl_Users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  display_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  label TEXT DEFAULT NULL,
  url TEXT DEFAULT NULL,
  avatar TEXT DEFAULT NULL,
  github TEXT DEFAULT NULL,
  twitter TEXT DEFAULT NULL,
  facebook TEXT DEFAULT NULL,
  google TEXT DEFAULT NULL,
  weibo TEXT DEFAULT NULL,
  qq TEXT DEFAULT NULL,
  oidc TEXT DEFAULT NULL,
  huawei TEXT DEFAULT NULL,
  "2fa" TEXT DEFAULT NULL,
  createdAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now')),
  updatedAt TEXT DEFAULT (strftime('%Y-%m-%d %H:%M:%S', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_user_email ON wl_Users (email);

CREATE TABLE IF NOT EXISTS wl_Passkeys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credential_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  transports TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  last_used_at TEXT NOT NULL DEFAULT '',
  removed_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS wl_Passkeys_credential_id ON wl_Passkeys (credential_id);

-- Sign-in attempts and passkey requests per address (window counters), and passkey challenges already used: kept
-- here rather than in memory, which each Worker isolate has its own of.
CREATE TABLE IF NOT EXISTS wl_Limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_limits_reset ON wl_Limits (reset);
