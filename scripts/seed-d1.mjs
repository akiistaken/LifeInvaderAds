#!/usr/bin/env node
/**
 * Generates SQL seed statements from local LifeInvaderAds JSON files
 * (users, notes, preferences, messages, config, and bundled datasets)
 * and optionally executes them against local or remote Cloudflare D1.
 *
 * Usage:
 *   node scripts/seed-d1.mjs --sql-only      # Write worker/seed.sql only
 *   node scripts/seed-d1.mjs --local         # Write & apply to local D1
 *   node scripts/seed-d1.mjs --remote        # Write & apply to remote D1
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const AUTH_DIR = path.join(ROOT, 'auth-server');
const AUTH_DATA_DIR = path.join(AUTH_DIR, 'data');
const OUT_SQL = path.join(ROOT, 'worker', 'seed.sql');

function sqlStr(val) {
    return `'${String(val ?? '').replace(/'/g, "''")}'`;
}

function readJsonSafe(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (e) {
        console.warn(`[seed] Warning: could not parse ${filePath}: ${e.message}`);
    }
    return fallback;
}

const statements = [];
const now = Date.now();
const nowIso = new Date(now).toISOString();

// 1. Users
const usersData = readJsonSafe(path.join(AUTH_DIR, 'users.json'), {
    users: [{ name: 'Admin', pin: '7978', role: 'admin' }],
});
const usersList = Array.isArray(usersData?.users) && usersData.users.length > 0
    ? usersData.users
    : [{ name: 'Admin', pin: '7978', role: 'admin' }];

for (const u of usersList) {
    if (!u.pin || !u.name) continue;
    statements.push(
        `INSERT OR REPLACE INTO users (pin, name, role, suspended, suspend_reason, current_location, previous_location, last_login_ip) VALUES (${sqlStr(u.pin)}, ${sqlStr(u.name)}, ${sqlStr(u.role || 'user')}, ${u.suspended ? 1 : 0}, ${sqlStr(u.suspendReason || '')}, ${sqlStr(u.currentLocation || '')}, ${sqlStr(u.previousLocation || '')}, ${sqlStr(u.lastLoginIP || '')});`
    );
}

// 2. Notes
const notesData = readJsonSafe(path.join(AUTH_DIR, 'notes.json'), {});
for (const [userName, content] of Object.entries(notesData)) {
    statements.push(
        `INSERT OR REPLACE INTO notes (user_name, content, updated_at) VALUES (${sqlStr(userName)}, ${sqlStr(content)}, ${now});`
    );
}

// 3. Preferences
const prefsData = readJsonSafe(path.join(AUTH_DIR, 'preferences.json'), {});
for (const [userName, prefs] of Object.entries(prefsData)) {
    statements.push(
        `INSERT OR REPLACE INTO preferences (user_name, prefs_json, updated_at) VALUES (${sqlStr(userName)}, ${sqlStr(JSON.stringify(prefs || {}))}, ${now});`
    );
}

// 4. Messages (optional)
const msgsData = readJsonSafe(path.join(AUTH_DIR, 'messages.json'), {});
for (const [threadUser, list] of Object.entries(msgsData)) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
        statements.push(
            `INSERT INTO messages (thread_user, sender, recipient, text, ts, read) VALUES (${sqlStr(threadUser)}, ${sqlStr(m.from || '')}, ${sqlStr(m.to || '')}, ${sqlStr(m.text || '')}, ${Number(m.ts) || now}, ${m.read ? 1 : 0});`
        );
    }
}

// 5. Config & App State
const configObj = readJsonSafe(
    path.join(AUTH_DATA_DIR, 'config.json'),
    readJsonSafe(path.join(ROOT, 'config.json'), {
        doc1_url: '',
        templates_url: '',
        cars_url: '',
        manager_url: '',
        supervisor_url: '',
        copy_paste_url: '',
        last_updated: 'Never',
    })
);
statements.push(
    `INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('config', ${sqlStr(JSON.stringify(configObj))});`
);
statements.push(
    `INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('maintenance', ${sqlStr(JSON.stringify(Boolean(configObj.maintenance)))});`
);
statements.push(
    `INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('global_alert', ${sqlStr(JSON.stringify(configObj.globalAlert || null))});`
);
statements.push(
    `INSERT OR IGNORE INTO app_state (key, value_json) VALUES ('global_sync_last_ts', '0');`
);
statements.push(
    `INSERT OR IGNORE INTO app_state (key, value_json) VALUES ('global_reload_ts', ${sqlStr(String(now))});`
);

// 6. Bundled / Synced Datasets (chunked to stay well under D1's 100 KB SQL statement limit)
const CHUNK_SIZE = 40000;
const datasetFiles = [
    'parsed_items.json',
    'templates.json',
    'policy.json',
    'items.json',
    'manager.json',
    'supervisor.json',
    'copy_paste.json',
    'config.json',
];

for (const filename of datasetFiles) {
    const authPath = path.join(AUTH_DATA_DIR, filename);
    const rootPath = path.join(ROOT, filename);
    const chosen = fs.existsSync(authPath) ? authPath : (fs.existsSync(rootPath) ? rootPath : null);
    if (!chosen) continue;

    const raw = fs.readFileSync(chosen, 'utf8');
    // Validate & minify JSON to minimize storage and statement size
    const minified = JSON.stringify(JSON.parse(raw));
    statements.push(`DELETE FROM dataset_chunks WHERE filename = ${sqlStr(filename)};`);
    for (let i = 0, idx = 0; i < minified.length; i += CHUNK_SIZE, idx++) {
        const chunk = minified.slice(i, i + CHUNK_SIZE);
        statements.push(
            `INSERT INTO dataset_chunks (filename, chunk_index, chunk_text, updated_at) VALUES (${sqlStr(filename)}, ${idx}, ${sqlStr(chunk)}, ${sqlStr(nowIso)});`
        );
    }
}

fs.mkdirSync(path.dirname(OUT_SQL), { recursive: true });
fs.writeFileSync(OUT_SQL, statements.join('\n') + '\n', 'utf8');
console.log(`[seed] Wrote ${statements.length} SQL statements to ${path.relative(ROOT, OUT_SQL)}`);

const args = process.argv.slice(2);
const isLocal = args.includes('--local');
const isRemote = args.includes('--remote');

if (isLocal || isRemote) {
    const modeFlag = isRemote ? '--remote' : '--local';
    const wranglerBin = path.join(
        ROOT,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
    );
    console.log(`[seed] Executing seed against D1 (${modeFlag})...`);
    const cmd = process.platform === 'win32' ? 'cmd.exe' : wranglerBin;
    const cmdArgs = process.platform === 'win32'
        ? ['/c', wranglerBin, 'd1', 'execute', 'lifeinvader-db', modeFlag, '--file', OUT_SQL]
        : ['d1', 'execute', 'lifeinvader-db', modeFlag, '--file', OUT_SQL];
    execFileSync(cmd, cmdArgs, {
        cwd: ROOT,
        stdio: 'inherit',
    });
    console.log('[seed] Done.');
}
