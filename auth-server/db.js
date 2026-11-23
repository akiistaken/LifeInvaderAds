const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(__dirname, 'users.json');
const SESSIONS_FILE = path.join(__dirname, 'sessions.json');
const NOTES_FILE = path.join(__dirname, 'notes.json');
const PREFS_FILE = path.join(__dirname, 'preferences.json');
const MESSAGES_FILE = path.join(__dirname, 'messages.json');

const SEED_DATA_FILES = [
    'config.json',
    'parsed_items.json',
    'templates.json',
    'policy.json',
    'items.json',
    'manager.json',
];

const DEFAULT_ADMIN_PIN = process.env.ADMIN_PIN || '7978';

function getConnectionString() {
    return (process.env.DATABASE_URL || process.env.POSTGRES_URI || '').trim();
}

function buildPoolConfig(rawUrl) {
    const sslEnv = (process.env.DATABASE_SSL || process.env.PGSSLMODE || '').toLowerCase();
    let useSsl = false;
    let rejectUnauthorized = false;
    let connectionString = rawUrl;

    try {
        const parsed = new URL(rawUrl);
        const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
        const sslParam = (parsed.searchParams.get('ssl') || '').toLowerCase();

        if (sslEnv === 'false' || sslEnv === '0' || sslEnv === 'disable' || sslMode === 'disable') {
            useSsl = false;
        } else if (
            sslEnv === 'strict' ||
            sslEnv === 'verify-full' ||
            sslMode === 'verify-full'
        ) {
            useSsl = true;
            rejectUnauthorized = true;
        } else if (
            sslEnv === 'true' ||
            sslEnv === '1' ||
            sslEnv === 'require' ||
            sslMode === 'require' ||
            sslMode === 'prefer' ||
            sslMode === 'no-verify' ||
            sslParam === 'true'
        ) {
            useSsl = true;
            rejectUnauthorized = false;
            // Remove sslmode from URL so pg v8 doesn't override rejectUnauthorized: false
            parsed.searchParams.delete('sslmode');
            connectionString = parsed.toString();
        }
    } catch {
        // Keep rawUrl if URL parsing fails
        if (sslEnv === 'true' || sslEnv === '1' || sslEnv === 'require') {
            useSsl = true;
        }
    }

    return {
        connectionString,
        ssl: useSsl ? { rejectUnauthorized } : false,
        max: Number(process.env.PG_POOL_MAX || 10),
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
    };
}

function readJsonSafe(filePath, fallback) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return fallback;
    }
}

function writeJsonSafe(filePath, data) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function ensureLocalSeedFiles() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    for (const filename of SEED_DATA_FILES) {
        const destination = path.join(DATA_DIR, filename);
        const source = path.join(__dirname, '..', filename);
        if (!fs.existsSync(destination) && fs.existsSync(source)) {
            fs.copyFileSync(source, destination);
        }
    }
    if (!fs.existsSync(USERS_FILE)) {
        writeJsonSafe(USERS_FILE, {
            users: [{ name: 'Admin', pin: DEFAULT_ADMIN_PIN, role: 'admin' }],
        });
    }
}

function createStorage() {
    const connStr = getConnectionString();
    const usePostgres = Boolean(connStr);
    let pool = null;

    const mode = usePostgres ? 'postgres' : 'json';

    async function init() {
        if (!usePostgres) {
            ensureLocalSeedFiles();
            console.log(`[Storage] Running in local JSON mode (${DATA_DIR})`);
            return;
        }

        const { Pool } = require('pg');
        pool = new Pool(buildPoolConfig(connStr));

        pool.on('error', (err) => {
            console.error('[Postgres] Unexpected idle client error:', err.message);
        });

        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                pin TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                suspended BOOLEAN NOT NULL DEFAULT FALSE,
                suspend_reason TEXT NOT NULL DEFAULT '',
                current_location TEXT NOT NULL DEFAULT '',
                previous_location TEXT NOT NULL DEFAULT '',
                last_login_ip TEXT NOT NULL DEFAULT '',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                pin TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                name TEXT NOT NULL,
                ip TEXT NOT NULL DEFAULT '',
                created BIGINT NOT NULL,
                last_seen BIGINT NOT NULL,
                suspended BOOLEAN NOT NULL DEFAULT FALSE,
                suspend_reason TEXT NOT NULL DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_pin ON sessions (pin);

            CREATE TABLE IF NOT EXISTS notes (
                user_name TEXT PRIMARY KEY,
                content TEXT NOT NULL DEFAULT '',
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS preferences (
                user_name TEXT PRIMARY KEY,
                prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS messages (
                id BIGSERIAL PRIMARY KEY,
                thread_key TEXT NOT NULL,
                from_user TEXT NOT NULL,
                to_user TEXT NOT NULL,
                text TEXT NOT NULL,
                ts BIGINT NOT NULL,
                read BOOLEAN NOT NULL DEFAULT FALSE
            );

            CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages (thread_key, ts);

            CREATE TABLE IF NOT EXISTS app_data (
                key TEXT PRIMARY KEY,
                payload JSONB NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
        `);

        // Seed default admin user if users table is empty
        const { rows: userCountRows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
        if (userCountRows[0].cnt === 0) {
            const localUsers = readJsonSafe(USERS_FILE, null);
            const seedUsers =
                localUsers && Array.isArray(localUsers.users) && localUsers.users.length > 0
                    ? localUsers.users
                    : [{ name: 'Admin', pin: DEFAULT_ADMIN_PIN, role: 'admin' }];

            for (const u of seedUsers) {
                await pool.query(
                    `INSERT INTO users (pin, name, role, suspended, suspend_reason, current_location, previous_location, last_login_ip)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                     ON CONFLICT (pin) DO NOTHING`,
                    [
                        String(u.pin),
                        String(u.name || 'User'),
                        String(u.role || 'user'),
                        Boolean(u.suspended),
                        String(u.suspendReason || ''),
                        String(u.currentLocation || ''),
                        String(u.previousLocation || ''),
                        String(u.lastLoginIP || ''),
                    ]
                );
            }
            console.log(`[Postgres] Seeded ${seedUsers.length} user(s)`);
        }

        // Seed bundled data files into app_data if missing
        for (const filename of SEED_DATA_FILES) {
            const { rows } = await pool.query('SELECT 1 FROM app_data WHERE key = $1', [filename]);
            if (rows.length === 0) {
                const localPath = path.join(DATA_DIR, filename);
                const rootPath = path.join(__dirname, '..', filename);
                const sourcePath = fs.existsSync(localPath) ? localPath : rootPath;
                if (fs.existsSync(sourcePath)) {
                    const payload = readJsonSafe(sourcePath, null);
                    if (payload !== null) {
                        await pool.query(
                            `INSERT INTO app_data (key, payload, updated_at)
                             VALUES ($1, $2::jsonb, NOW())
                             ON CONFLICT (key) DO NOTHING`,
                            [filename, JSON.stringify(payload)]
                        );
                        console.log(`[Postgres] Seeded app_data: ${filename}`);
                    }
                }
            }
        }

        console.log('[Storage] Connected to PostgreSQL');
    }

    async function healthCheck() {
        if (!usePostgres) return { mode, ok: true };
        try {
            await pool.query('SELECT 1');
            return { mode, ok: true };
        } catch (err) {
            return { mode, ok: false, error: err.message };
        }
    }

    async function close() {
        if (pool) await pool.end();
    }

    // ─── Users ───
    function mapUserRow(r) {
        return {
            name: r.name,
            pin: r.pin,
            role: r.role || 'user',
            suspended: Boolean(r.suspended),
            suspendReason: r.suspend_reason || '',
            currentLocation: r.current_location || '',
            previousLocation: r.previous_location || '',
            lastLoginIP: r.last_login_ip || '',
        };
    }

    async function getUsers() {
        if (!usePostgres) {
            return readJsonSafe(USERS_FILE, {
                users: [{ name: 'Admin', pin: DEFAULT_ADMIN_PIN, role: 'admin' }],
            });
        }
        const { rows } = await pool.query(
            'SELECT pin, name, role, suspended, suspend_reason, current_location, previous_location, last_login_ip FROM users ORDER BY created_at ASC, name ASC'
        );
        return { users: rows.map(mapUserRow) };
    }

    async function findUserByPin(pin) {
        if (!usePostgres) {
            const data = await getUsers();
            return data.users.find((u) => u.pin === pin) || null;
        }
        const { rows } = await pool.query(
            'SELECT pin, name, role, suspended, suspend_reason, current_location, previous_location, last_login_ip FROM users WHERE pin = $1',
            [pin]
        );
        return rows[0] ? mapUserRow(rows[0]) : null;
    }

    async function addUser({ name, pin, role = 'user' }) {
        if (!usePostgres) {
            const data = await getUsers();
            data.users.push({ name, pin, role });
            writeJsonSafe(USERS_FILE, data);
            return;
        }
        await pool.query(
            'INSERT INTO users (pin, name, role) VALUES ($1, $2, $3)',
            [pin, name, role]
        );
    }

    async function deleteUser(pin) {
        if (!usePostgres) {
            const data = await getUsers();
            const idx = data.users.findIndex((u) => u.pin === pin);
            if (idx === -1) return false;
            data.users.splice(idx, 1);
            writeJsonSafe(USERS_FILE, data);
            return true;
        }
        const res = await pool.query('DELETE FROM users WHERE pin = $1', [pin]);
        return res.rowCount > 0;
    }

    async function setUserSuspension(pin, suspended, reason = '') {
        if (!usePostgres) {
            const data = await getUsers();
            const user = data.users.find((u) => u.pin === pin);
            if (!user) return null;
            user.suspended = Boolean(suspended);
            user.suspendReason = suspended ? reason : '';
            writeJsonSafe(USERS_FILE, data);
            return user;
        }
        const { rows } = await pool.query(
            `UPDATE users
             SET suspended = $2, suspend_reason = $3
             WHERE pin = $1
             RETURNING pin, name, role, suspended, suspend_reason, current_location, previous_location, last_login_ip`,
            [pin, Boolean(suspended), suspended ? reason : '']
        );
        return rows[0] ? mapUserRow(rows[0]) : null;
    }

    async function updateUserLocation(pin, loc, ip) {
        if (!usePostgres) {
            const data = await getUsers();
            const user = data.users.find((u) => u.pin === pin);
            if (!user) return;
            if (user.currentLocation && user.currentLocation !== loc) {
                user.previousLocation = user.currentLocation;
            }
            user.currentLocation = loc;
            user.lastLoginIP = ip;
            writeJsonSafe(USERS_FILE, data);
            return;
        }
        await pool.query(
            `UPDATE users
             SET previous_location = CASE
                     WHEN current_location <> '' AND current_location <> $2 THEN current_location
                     ELSE previous_location
                 END,
                 current_location = $2,
                 last_login_ip = $3
             WHERE pin = $1`,
            [pin, loc, ip]
        );
    }

    // ─── Sessions ───
    async function loadSessions() {
        if (!usePostgres) {
            const obj = readJsonSafe(SESSIONS_FILE, {});
            return new Map(Object.entries(obj));
        }
        const { rows } = await pool.query(
            'SELECT token, pin, role, name, ip, created, last_seen, suspended, suspend_reason FROM sessions'
        );
        const map = new Map();
        for (const r of rows) {
            map.set(r.token, {
                pin: r.pin,
                role: r.role,
                name: r.name,
                ip: r.ip,
                created: Number(r.created),
                lastSeen: Number(r.last_seen),
                suspended: Boolean(r.suspended),
                suspendReason: r.suspend_reason || '',
            });
        }
        return map;
    }

    async function upsertSession(token, sess) {
        if (!usePostgres) return;
        await pool.query(
            `INSERT INTO sessions (token, pin, role, name, ip, created, last_seen, suspended, suspend_reason)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (token) DO UPDATE SET
                 last_seen = EXCLUDED.last_seen,
                 suspended = EXCLUDED.suspended,
                 suspend_reason = EXCLUDED.suspend_reason`,
            [
                token,
                sess.pin,
                sess.role || 'user',
                sess.name,
                sess.ip || '',
                sess.created,
                sess.lastSeen || sess.created,
                Boolean(sess.suspended),
                sess.suspendReason || '',
            ]
        );
    }

    async function deleteSessionsByPin(pin) {
        if (!usePostgres) return;
        await pool.query('DELETE FROM sessions WHERE pin = $1', [pin]);
    }

    async function deleteAllSessionsExcept(keepToken) {
        if (!usePostgres) return;
        if (keepToken) {
            await pool.query('DELETE FROM sessions WHERE token <> $1', [keepToken]);
        } else {
            await pool.query('DELETE FROM sessions');
        }
    }

    async function saveSessionsSnapshot(sessionsMap) {
        if (!usePostgres) {
            try {
                writeJsonSafe(SESSIONS_FILE, Object.fromEntries(sessionsMap));
            } catch (e) {
                console.error('Error saving sessions:', e.message);
            }
            return;
        }
        // Sync last_seen timestamps and prune removed tokens
        const entries = Array.from(sessionsMap.entries());
        const tokens = entries.map(([t]) => t);
        if (tokens.length === 0) {
            await pool.query('DELETE FROM sessions');
            return;
        }
        await pool.query('DELETE FROM sessions WHERE NOT (token = ANY($1::text[]))', [tokens]);
        for (const [token, sess] of entries) {
            await upsertSession(token, sess);
        }
    }

    // ─── Preferences ───
    async function loadAllPreferences() {
        if (!usePostgres) {
            return readJsonSafe(PREFS_FILE, {});
        }
        const { rows } = await pool.query('SELECT user_name, prefs FROM preferences');
        const out = {};
        for (const r of rows) {
            out[r.user_name] = r.prefs || {};
        }
        return out;
    }

    async function saveUserPreferences(userName, prefsObj, allPrefsCache) {
        if (!usePostgres) {
            try {
                writeJsonSafe(PREFS_FILE, allPrefsCache);
            } catch (e) {
                console.error('[Prefs] Error saving preferences:', e.message);
            }
            return;
        }
        await pool.query(
            `INSERT INTO preferences (user_name, prefs, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (user_name) DO UPDATE SET
                 prefs = EXCLUDED.prefs,
                 updated_at = NOW()`,
            [userName, JSON.stringify(prefsObj)]
        );
    }

    // ─── Notes ───
    async function getNote(userName) {
        if (!usePostgres) {
            const allNotes = readJsonSafe(NOTES_FILE, {});
            return allNotes[userName] || '';
        }
        const { rows } = await pool.query('SELECT content FROM notes WHERE user_name = $1', [userName]);
        return rows[0] ? rows[0].content : '';
    }

    async function saveNote(userName, content) {
        if (!usePostgres) {
            const allNotes = readJsonSafe(NOTES_FILE, {});
            allNotes[userName] = content;
            writeJsonSafe(NOTES_FILE, allNotes);
            return;
        }
        await pool.query(
            `INSERT INTO notes (user_name, content, updated_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (user_name) DO UPDATE SET
                 content = EXCLUDED.content,
                 updated_at = NOW()`,
            [userName, content]
        );
    }

    // ─── Messages ───
    async function getMessagesThread(threadKey, markReadForUser = null) {
        if (!usePostgres) {
            const allMsgs = readJsonSafe(MESSAGES_FILE, {});
            const thread = allMsgs[threadKey] || [];
            if (markReadForUser) {
                let dirty = false;
                thread.forEach((m) => {
                    if (m.to === markReadForUser && !m.read) {
                        m.read = true;
                        dirty = true;
                    }
                });
                if (dirty) {
                    allMsgs[threadKey] = thread;
                    try {
                        writeJsonSafe(MESSAGES_FILE, allMsgs);
                    } catch {}
                }
            }
            return thread;
        }

        if (markReadForUser) {
            await pool.query(
                'UPDATE messages SET read = TRUE WHERE thread_key = $1 AND to_user = $2 AND read = FALSE',
                [threadKey, markReadForUser]
            );
        }

        const { rows } = await pool.query(
            'SELECT from_user, to_user, text, ts, read FROM messages WHERE thread_key = $1 ORDER BY ts ASC, id ASC',
            [threadKey]
        );
        return rows.map((r) => ({
            from: r.from_user,
            to: r.to_user,
            text: r.text,
            ts: Number(r.ts),
            read: Boolean(r.read),
        }));
    }

    async function getMessageUsersSummary(adminName) {
        if (!usePostgres) {
            const allMsgs = readJsonSafe(MESSAGES_FILE, {});
            const usersList = Object.keys(allMsgs).map((userName) => {
                const thread = allMsgs[userName] || [];
                const unread = thread.filter((m) => m.to === adminName && !m.read).length;
                const lastMsg = thread.length > 0 ? thread[thread.length - 1] : null;
                return {
                    name: userName,
                    unread,
                    lastMessage: lastMsg?.text || '',
                    lastTs: lastMsg?.ts || 0,
                };
            });
            usersList.sort((a, b) => b.lastTs - a.lastTs);
            return usersList;
        }

        const { rows } = await pool.query(
            `SELECT
                m.thread_key AS name,
                COUNT(*) FILTER (WHERE m.to_user = $1 AND m.read = FALSE)::int AS unread,
                (ARRAY_AGG(m.text ORDER BY m.ts DESC, m.id DESC))[1] AS last_message,
                MAX(m.ts)::bigint AS last_ts
             FROM messages m
             GROUP BY m.thread_key
             ORDER BY last_ts DESC`,
            [adminName]
        );
        return rows.map((r) => ({
            name: r.name,
            unread: Number(r.unread || 0),
            lastMessage: r.last_message || '',
            lastTs: Number(r.last_ts || 0),
        }));
    }

    async function appendMessage(threadKey, msg) {
        if (!usePostgres) {
            const allMsgs = readJsonSafe(MESSAGES_FILE, {});
            if (!allMsgs[threadKey]) allMsgs[threadKey] = [];
            allMsgs[threadKey].push(msg);
            if (allMsgs[threadKey].length > 200) {
                allMsgs[threadKey] = allMsgs[threadKey].slice(-200);
            }
            writeJsonSafe(MESSAGES_FILE, allMsgs);
            return;
        }

        await pool.query(
            `INSERT INTO messages (thread_key, from_user, to_user, text, ts, read)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [threadKey, msg.from, msg.to, msg.text, msg.ts, Boolean(msg.read)]
        );

        // Keep max 200 messages per thread
        await pool.query(
            `DELETE FROM messages
             WHERE thread_key = $1
               AND id NOT IN (
                   SELECT id FROM messages WHERE thread_key = $1 ORDER BY ts DESC, id DESC LIMIT 200
               )`,
            [threadKey]
        );
    }

    // ─── App Data & Config ───
    async function getDataFile(filename) {
        const safeName = path.basename(filename);
        if (!usePostgres) {
            const filePath = path.join(DATA_DIR, safeName);
            if (!fs.existsSync(filePath)) return null;
            return readJsonSafe(filePath, null);
        }
        const { rows } = await pool.query('SELECT payload FROM app_data WHERE key = $1', [safeName]);
        return rows[0] ? rows[0].payload : null;
    }

    async function saveDataFile(filename, payload) {
        const safeName = path.basename(filename);
        if (!usePostgres) {
            if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
            writeJsonSafe(path.join(DATA_DIR, safeName), payload);
            return;
        }
        await pool.query(
            `INSERT INTO app_data (key, payload, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET
                 payload = EXCLUDED.payload,
                 updated_at = NOW()`,
            [safeName, JSON.stringify(payload)]
        );
    }

    return {
        mode,
        DATA_DIR,
        USERS_FILE,
        init,
        healthCheck,
        close,
        getUsers,
        findUserByPin,
        addUser,
        deleteUser,
        setUserSuspension,
        updateUserLocation,
        loadSessions,
        upsertSession,
        deleteSessionsByPin,
        deleteAllSessionsExcept,
        saveSessionsSnapshot,
        loadAllPreferences,
        saveUserPreferences,
        getNote,
        saveNote,
        getMessagesThread,
        getMessageUsersSummary,
        appendMessage,
        getDataFile,
        saveDataFile,
    };
}

module.exports = { createStorage, buildPoolConfig };
