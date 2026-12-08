-- LifeInvaderAds Cloudflare D1 Schema

CREATE TABLE IF NOT EXISTS users (
    pin TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    suspended INTEGER NOT NULL DEFAULT 0,
    suspend_reason TEXT NOT NULL DEFAULT '',
    current_location TEXT NOT NULL DEFAULT '',
    previous_location TEXT NOT NULL DEFAULT '',
    last_login_ip TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    pin TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    name TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '0.0.0.0',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    suspended INTEGER NOT NULL DEFAULT 0,
    suspend_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_pin ON sessions(pin);
CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions(last_seen_at);

CREATE TABLE IF NOT EXISTS notes (
    user_name TEXT PRIMARY KEY,
    content TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS preferences (
    user_name TEXT PRIMARY KEY,
    prefs_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_user TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    text TEXT NOT NULL,
    ts INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages(thread_user, ts);
CREATE INDEX IF NOT EXISTS idx_messages_recipient_read ON messages(recipient, read);

CREATE TABLE IF NOT EXISTS rate_limits (
    ip TEXT NOT NULL,
    kind TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    block_expiry INTEGER NOT NULL DEFAULT 0,
    next_block_ms INTEGER NOT NULL DEFAULT 60000,
    last_ts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ip, kind)
);

CREATE TABLE IF NOT EXISTS app_state (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_chunks (
    filename TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    chunk_text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (filename, chunk_index)
);

-- Ensure default admin exists on a fresh database
INSERT OR IGNORE INTO users (pin, name, role) VALUES ('7978', 'Admin', 'admin');
