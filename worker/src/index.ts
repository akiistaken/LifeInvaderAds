const SERVER_API_VERSION = 3;
const IP_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours
const SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const SESSION_INACTIVE_MS = 2 * 60 * 60 * 1000; // 2 hours
const SESSION_TOUCH_INTERVAL_MS = 3 * 60 * 1000; // Throttle last_seen_at writes to every 3 min
const ACTIVE_SESSION_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_MESSAGES_PER_THREAD = 200;
const DATASET_CHUNK_SIZE = 40000;
const STATUS_FRESH_MS = 15_000;
const STATUS_STALE_SEC = 600;
const STATUS_STALE_MS = STATUS_STALE_SEC * 1000;

type D1Queryable = Pick<D1Database, 'prepare'>;

type SyncStatusSnapshot = {
    lastUpdated: string | null;
    lastSyncTs: number;
    reloadTs: number;
};

let maintenanceMemo: { value: boolean; fetchedAt: number } | null = null;

function getEdgeCacheKey(origin: string, name: string): Request {
    return new Request(`${origin}/__edge_cache/${name}`, { method: 'GET' });
}

function invalidateMaintenanceCache(origin: string, ctx: ExecutionContext): void {
    maintenanceMemo = null;
    ctx.waitUntil(caches.default.delete(getEdgeCacheKey(origin, 'maintenance')).catch(() => false));
}

async function fetchAndCacheMaintenance(
    cacheKey: Request,
    db: D1Database,
    ctx: ExecutionContext
): Promise<boolean> {
    const value = await getAppState<boolean>(db, 'maintenance', false);
    const fetchedAt = Date.now();
    maintenanceMemo = { value, fetchedAt };
    ctx.waitUntil(
        caches.default
            .put(
                cacheKey,
                new Response(JSON.stringify({ maintenance: value, fetchedAt }), {
                    headers: {
                        'Content-Type': 'application/json',
                        'Cache-Control': `public, max-age=${STATUS_STALE_SEC}`,
                    },
                })
            )
            .catch(() => {})
    );
    return value;
}

async function getCachedMaintenance(
    request: Request,
    db: D1Database,
    ctx: ExecutionContext
): Promise<boolean> {
    const now = Date.now();
    const origin = new URL(request.url).origin;
    const cacheKey = getEdgeCacheKey(origin, 'maintenance');

    if (maintenanceMemo && now - maintenanceMemo.fetchedAt < STATUS_STALE_MS) {
        if (now - maintenanceMemo.fetchedAt >= STATUS_FRESH_MS) {
            ctx.waitUntil(fetchAndCacheMaintenance(cacheKey, db, ctx).catch(() => {}));
        }
        return maintenanceMemo.value;
    }

    try {
        const cached = await caches.default.match(cacheKey);
        if (cached) {
            const parsed = (await cached.json()) as { maintenance?: boolean; fetchedAt?: number };
            const value = Boolean(parsed.maintenance);
            const fetchedAt = Number(parsed.fetchedAt || now);
            maintenanceMemo = { value, fetchedAt };
            if (now - fetchedAt >= STATUS_FRESH_MS) {
                ctx.waitUntil(fetchAndCacheMaintenance(cacheKey, db, ctx).catch(() => {}));
            }
            return value;
        }
    } catch {
        // Fallback to D1 on cache error
    }

    return fetchAndCacheMaintenance(cacheKey, db, ctx);
}

// Read sync status fresh from D1 on every request. This is a single 3-row
// app_state query, and caching it (even stale-while-revalidate) made
// /sync/status keep reporting the pre-ingest timestamp for up to a minute
// after a sync landed — the exact window users check it in.
async function fetchSyncStatus(
    db: D1Database,
    ctx: ExecutionContext
): Promise<SyncStatusSnapshot> {
    const stateRows = await db
        .prepare(
            "SELECT key, value_json FROM app_state WHERE key IN ('global_sync_last_ts', 'global_reload_ts', 'last_dataset_updated_at')"
        )
        .all<{ key: string; value_json: string }>();

    let lastSyncTs = 0;
    let reloadTs = 0;
    let lastUpdated: string | null = null;

    for (const row of stateRows.results || []) {
        try {
            const parsed = JSON.parse(row.value_json);
            if (row.key === 'global_sync_last_ts') lastSyncTs = Number(parsed || 0);
            else if (row.key === 'global_reload_ts') reloadTs = Number(parsed || 0);
            else if (row.key === 'last_dataset_updated_at' && typeof parsed === 'string') lastUpdated = parsed;
        } catch {
            // ignore malformed JSON
        }
    }

    // One-time fallback if last_dataset_updated_at hasn't been written yet (reads only 1 tiny column, never chunk_text)
    if (!lastUpdated) {
        const row = await db
            .prepare("SELECT updated_at FROM dataset_chunks WHERE filename = 'parsed_items.json' LIMIT 1")
            .first<{ updated_at: string }>();
        if (row?.updated_at) {
            lastUpdated = row.updated_at;
            ctx.waitUntil(setAppState(db, 'last_dataset_updated_at', lastUpdated).catch(() => {}));
        }
    }

    return { lastUpdated, lastSyncTs, reloadTs };
}

const ALLOWED_DATASETS = new Set([
    'parsed_items.json',
    'templates.json',
    'policy.json',
    'items.json',
    'manager.json',
    'supervisor.json',
    'copy_paste.json',
    'config.json',
]);

type UserRow = {
    pin: string;
    name: string;
    role: string;
    suspended: number;
    suspend_reason: string;
    current_location: string;
    previous_location: string;
    last_login_ip: string;
};

type SessionRow = {
    token: string;
    pin: string;
    role: string;
    name: string;
    ip: string;
    created_at: number;
    last_seen_at: number;
    suspended: number;
    suspend_reason: string;
};

type RateLimitRow = {
    ip: string;
    kind: string;
    count: number;
    block_expiry: number;
    next_block_ms: number;
    last_ts: number;
};

type MessageRow = {
    id: number;
    thread_user: string;
    sender: string;
    recipient: string;
    text: string;
    ts: number;
    read: number;
};

type GlobalAlert = {
    type: 'success' | 'warning' | 'danger' | 'info';
    message: string;
    ts: number;
} | null;

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
        },
    });
}

function getClientIP(request: Request): string {
    return (
        request.headers.get('CF-Connecting-IP') ||
        request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
        '0.0.0.0'
    );
}

function getLocationFromCF(request: Request, ip: string): string {
    if (!ip || ip === '0.0.0.0' || ip === '127.0.0.1' || ip === '::1' || ip.startsWith('192.168.') || ip.startsWith('10.')) {
        return 'Local';
    }
    const cf = request.cf as { city?: string; region?: string; country?: string } | undefined;
    if (cf && (cf.city || cf.region || cf.country)) {
        return `${cf.city || '?'}, ${cf.region || '?'}, ${cf.country || '?'}`;
    }
    return 'Unknown';
}

function generateSecureToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function timingSafeSecretEqual(provided: string, expected: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [a, b] = await Promise.all([
        crypto.subtle.digest('SHA-256', encoder.encode(provided)),
        crypto.subtle.digest('SHA-256', encoder.encode(expected)),
    ]);
    return crypto.subtle.timingSafeEqual(a, b);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
    try {
        const parsed = await request.json();
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

async function getAppState<T>(db: D1Queryable, key: string, fallback: T): Promise<T> {
    const row = await db
        .prepare('SELECT value_json FROM app_state WHERE key = ?')
        .bind(key)
        .first<{ value_json: string }>();
    if (!row) return fallback;
    try {
        return JSON.parse(row.value_json) as T;
    } catch {
        return fallback;
    }
}

async function setAppState(db: D1Database, key: string, value: unknown): Promise<void> {
    await db
        .prepare('INSERT OR REPLACE INTO app_state (key, value_json) VALUES (?, ?)')
        .bind(key, JSON.stringify(value))
        .run();
}

async function getDataset(
    db: D1Queryable,
    filename: string
): Promise<{ content: string; updatedAt: string } | null> {
    const result = await db
        .prepare('SELECT chunk_text, updated_at FROM dataset_chunks WHERE filename = ? ORDER BY chunk_index ASC')
        .bind(filename)
        .all<{ chunk_text: string; updated_at: string }>();
    const rows = result.results || [];
    if (rows.length === 0) return null;
    return {
        content: rows.map((r) => r.chunk_text).join(''),
        updatedAt: rows[0].updated_at,
    };
}

function buildDatasetWriteBatch(
    db: D1Database,
    filename: string,
    serialized: string,
    updatedAt: string
): D1PreparedStatement[] {
    const stmts: D1PreparedStatement[] = [
        db.prepare('DELETE FROM dataset_chunks WHERE filename = ?').bind(filename),
    ];
    for (let i = 0, idx = 0; i < serialized.length; i += DATASET_CHUNK_SIZE, idx++) {
        stmts.push(
            db
                .prepare('INSERT INTO dataset_chunks (filename, chunk_index, chunk_text, updated_at) VALUES (?, ?, ?, ?)')
                .bind(filename, idx, serialized.slice(i, i + DATASET_CHUNK_SIZE), updatedAt)
        );
    }
    return stmts;
}

// ── Native Google Sheets sync ──────────────────────────────────────────────
// Fetches every tab of the configured spreadsheets directly from Google
// (gviz JSON export), extracts the same datasets the old GitHub Actions
// pipeline produced from the XLSX exports, and writes them to D1.
// Tab titles below are the *Google* titles. They differ from the XLSX sheet
// names in a few places because Excel forbids '/' in sheet names, so the
// XLSX export strips it ('24/7 Store' -> '247 Store', 'Misc / Own Business'
// -> 'Misc  Own Business', 'BOATS/PLANES/HELICOPTERS' ->
// 'BOATSPLANESHELICOPTERS', 'Business/Offices' -> 'BusinessOffices').
// Datasets are stored under the legacy XLSX-mangled keys so nothing
// downstream (frontend categories etc.) changes. If a tab is renamed in
// Google Sheets, update the title here or that tab's fetch will fall back
// to the first sheet — the sanity guards in syncDatasetsFromGoogleSheets
// exist to catch exactly that.
const SYNC_TEMPLATES_TITLES = [
    'Amusement Park', 'ATM', '24/7 Store', 'Ammunition Store', 'Bars',
    'Car Sharing', 'Car Wash', 'Clothing Store', 'Chip Tuning',
    'Electrical Station', 'Furniture', 'Farm', 'Family', 'Gas Station',
    'Hair Salon', 'Jewelry Store', 'Juice Shop', 'Law Firm', 'Office',
    'Misc / Own Business', 'Oil Well', 'Organisation', 'Shooting clubs',
    'Pet Shop', 'Parking', 'Tattoo Parlor', 'Service Station', 'Taxi Cab',
    'Warehouse',
];
const SYNC_CARS_TITLES = [
    'CARS', 'Car Name Changed', 'BOATS/PLANES/HELICOPTERS', 'MOTORCYCLES',
    'ITEMS', 'CLOTHING LIST', 'CLOTHING CLASSIFICATION GUIDE',
];
const SYNC_MANAGER_TITLES = [
    'Individuals', 'Business/Offices', 'Long Term Clients', 'Organisations',
    'Invaiders', 'Political Parties', 'Families', 'Parties',
    'Southside Influencers',
];
const SYNC_SUPERVISOR_TITLES = ['Easy', 'Medium', 'Hard', 'Very Hard'];
const SYNC_STORE_KEYS: Record<string, string> = {
    '24/7 Store': '247 Store',
    'Misc / Own Business': 'Misc  Own Business',
    'BOATS/PLANES/HELICOPTERS': 'BOATSPLANESHELICOPTERS',
    'Business/Offices': 'BusinessOffices',
};
// Fallbacks matching the repo config.json, used when the admin-configured
// URLs in D1 config are missing fields.
const SYNC_DEFAULT_IDS = {
    doc1: '1YT0tHQ1QmIfI50ABNL7yinwjt7htJPCBanGb6MCtbj8',
    templates: '1ZyY6Ra1B8LECTRPu55vEtd7_LYCcucnHcqkKdbfSfoI',
    cars: '1JRnWPhrh3ZoObE0RFnsdMJr53AyLld0-cgARPKMyB2I',
    manager: '18-GQo3-KdcVHGJwlwa0TrmwkxLPmDDTHxDz4HR8FUAc',
    supervisor: '1nQDPv9U6jxYLVPSh0TH7esJkKLlg88IgoJjvbPFe2So',
};

type SheetCell = string | number | boolean | null;
type SheetMatrix = SheetCell[][];
type GvizCell = { v?: unknown; f?: string } | null;
type GvizTable = {
    cols?: { label?: string }[];
    rows?: { c?: GvizCell[] }[];
};

function excelSerial(y: number, m: number, d: number): number {
    return Math.round(Date.UTC(y, m - 1, d) / 86400000) + 25569;
}

// Templates expiry cells that are real dates come back from gviz JSON as
// Date(...) values (handled in jsonCellValue). Text cells holding a slash
// date ('23/09/2026', '05/10/2026') were serialised as Excel serials by the
// old XLSX pipeline, so convert them back. Disambiguation: a first segment
// > 12 must be the day; otherwise assume MM/DD (Sheets' default locale) —
// this matches the serials the XLSX export produced for the live sheets.
function slashDateToSerial(t: string): number | null {
    const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    const day = a > 12 ? a : b;
    const month = a > 12 ? b : a;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return excelSerial(y, month, day);
}

function isEmptySheetRow(row: SheetCell[] | undefined): boolean {
    return !row || row.every((c) => c === null || c === undefined || String(c).trim() === '');
}

function rtrimSheetRow(row: SheetCell[]): SheetCell[] {
    let last = -1;
    for (let i = row.length - 1; i >= 0; i--) {
        const v = row[i];
        if (!(v === null || v === undefined || String(v).trim() === '')) { last = i; break; }
    }
    return last < 0 ? [] : row.slice(0, last + 1);
}

// Keep the header row, drop trailing empty rows and interior empty rows
// (SheetJS sheet_to_json pads sheets with empty rows that the frontend
// extraction ignores; keeping them only bloats the stored JSON).
function trimSheetMatrix(rows: SheetMatrix): SheetMatrix {
    let last = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
        if (!isEmptySheetRow(rows[i])) { last = i; break; }
    }
    if (last < 0) return [];
    const out: SheetMatrix = [rtrimSheetRow(rows[0])];
    for (let i = 1; i <= last; i++) {
        if (!isEmptySheetRow(rows[i])) out.push(rtrimSheetRow(rows[i]));
    }
    return out;
}

function jsonCellValue(cell: GvizCell, formatted: boolean, templateDates: boolean): SheetCell {
    if (!cell) return null;
    const raw: unknown = formatted && cell.f !== undefined ? cell.f : cell.v;
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
        const dm = raw.match(/^Date\((\d+),(\d+),(\d+)/);
        if (dm) return excelSerial(Number(dm[1]), Number(dm[2]) + 1, Number(dm[3]));
        if (templateDates) {
            const serial = slashDateToSerial(raw.trim());
            if (serial !== null) return serial;
        }
        return raw;
    }
    if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
    return String(raw);
}

function coerceLabelCell(label: string | undefined): SheetCell {
    if (label === undefined || label === null) return '';
    const t = String(label).trim();
    if (t !== '' && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return label;
}

async function fetchWithTimeout(url: string, timeoutMs = 30000): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { redirect: 'follow', signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchSheetMatrix(
    spreadsheetId: string,
    googleTitle: string,
    opts: { formatted: boolean; templateDates: boolean }
): Promise<SheetMatrix> {
    const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:json&headers=1&sheet=${encodeURIComponent(googleTitle)}`;
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
        throw new Error(`Failed to fetch sheet "${googleTitle}" (HTTP ${res.status})`);
    }
    const text = await res.text();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) {
        throw new Error(`Unexpected response for sheet "${googleTitle}"`);
    }
    const payload = JSON.parse(text.slice(start, end + 1)) as { table?: GvizTable };
    const table = payload.table;
    if (!table || !Array.isArray(table.rows)) {
        throw new Error(`Unexpected gviz response for sheet "${googleTitle}"`);
    }
    const labelRow: SheetCell[] = (table.cols || []).map((c) => coerceLabelCell(c.label));
    const rows: SheetMatrix = table.rows.map((r) => (r.c || []).map((cell) => jsonCellValue(cell, opts.formatted, opts.templateDates)));
    return trimSheetMatrix([labelRow, ...rows]);
}

function normalizeCarName(name: string): string {
    return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function extractCarNameChanges(sheets: Record<string, SheetMatrix>): Record<string, string> {
    const changes: Record<string, string> = {};
    for (const rows of Object.values(sheets)) {
        if (!Array.isArray(rows)) continue;
        const headerIndex = rows.findIndex((row) => Array.isArray(row) && row.some((cell) => typeof cell === 'string' && normalizeCarName(cell) === 'old car name'));
        if (headerIndex < 0) continue;
        const headers = rows[headerIndex];
        const columns: number[] = [];
        for (let column = 0; column < headers.length - 1; column++) {
            if (typeof headers[column] === 'string' && typeof headers[column + 1] === 'string' &&
                normalizeCarName(headers[column] as string) === 'old car name' &&
                normalizeCarName(headers[column + 1] as string) === 'new car name') columns.push(column);
        }
        for (const row of rows.slice(headerIndex + 1)) {
            if (!Array.isArray(row)) continue;
            for (const column of columns) {
                const oldName = row[column];
                const newName = row[column + 1];
                if (typeof oldName === 'string' && typeof newName === 'string' &&
                    oldName.trim() && newName.trim() && oldName.trim() !== '----' && newName.trim() !== '----') {
                    changes[oldName.trim()] = newName.trim();
                }
            }
        }
    }
    return changes;
}

function resolveCarName(name: string, changes: Record<string, string>): string {
    const normalized = normalizeCarName(name);
    for (const [oldName, newName] of Object.entries(changes)) {
        if (normalizeCarName(oldName) === normalized || normalizeCarName(newName) === normalized) return newName;
    }
    return name.trim();
}

const CLOTHING_HEADERS = new Set([
    'TOP', 'PANTS', 'SHOES', 'ACCESSORY', 'ANIMATED ACCESSORY',
    'HEADWEAR/MASK', 'WATCH', 'BACKPACK SKINS', 'SETS',
]);

function extractClothing(sheets: Record<string, SheetMatrix>): string[] {
    const rows = sheets['CLOTHING LIST'] || sheets.CLOTHING;
    if (!Array.isArray(rows) || !Array.isArray(rows[0])) return [];
    const columns: number[] = [];
    rows[0].forEach((header, column) => {
        if (typeof header === 'string' && CLOTHING_HEADERS.has(header.trim().replace(/\s+/g, ' ').toUpperCase())) {
            columns.push(column);
        }
    });
    if (columns.length === 0 && !sheets['CLOTHING LIST']) {
        for (let column = 0; column < rows[0].length; column += 2) columns.push(column);
    }
    const clothing = new Set<string>();
    for (const row of rows.slice(1)) {
        if (!Array.isArray(row)) continue;
        for (const column of columns) {
            const cell = row[column];
            if (typeof cell === 'string' && cell.trim() && cell.trim() !== '----') clothing.add(cell.trim());
        }
    }
    return [...clothing].sort();
}

function expandBracketedItems(items: string[]): string[] {
    const expanded: string[] = [];
    for (const item of items) {
        let match = item.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
        if (match) {
            const base = match[1].trim();
            const variants = match[2].replace(' and ', ', ').replace('&', ', ');
            expanded.push(base);
            if (variants.includes('quality')) {
                const knownQualities = ['low', 'medium', 'high', 'standard', 'premium', 'basic'];
                const cleaned = variants.replace('quality', '').replace(/\band\b/g, ',').replace(/&/g, ',');
                const parts = cleaned.split(',').map((s) => s.trim()).filter(Boolean);
                const finalParts: string[] = [];
                for (const p of parts) {
                    const words = p.split(/\s+/);
                    const found = words.filter((w) => knownQualities.includes(w.toLowerCase()));
                    if (found.length > 1) finalParts.push(...found);
                    else finalParts.push(p);
                }
                for (const part of finalParts) expanded.push(`${part} quality ${base}`);
            } else if (variants.includes('%')) {
                for (const part of variants.split(',').map((s) => s.trim()).filter(Boolean)) {
                    expanded.push(`${part} ${base}`);
                }
            } else if (variants.includes('/')) {
                for (const part of variants.split('/').map((s) => s.trim()).filter(Boolean)) {
                    expanded.push(`${part} ${base}`);
                }
            } else if (variants.includes('of type')) {
                const rangeMatch = variants.match(/of type\s+(\d+)\s*-\s*(\d+)/);
                if (rangeMatch) {
                    const start = parseInt(rangeMatch[1], 10);
                    const end = parseInt(rangeMatch[2], 10);
                    for (let n = start; n <= end; n++) expanded.push(`${base} of type ${n}`);
                } else if (variants.includes('-')) {
                    expanded.push(item);
                } else {
                    const numsStr = variants.replace('of type', '').replace(/or/g, ',').replace(/and/g, ',').trim();
                    for (const n of numsStr.split(',').map((s) => s.trim()).filter(Boolean)) {
                        expanded.push(`${base} of type ${n}`);
                    }
                }
            } else {
                expanded.push(item);
            }
            continue;
        }

        match = item.match(/^(.+?)\s+(\d+(?:\/\d+)+)$/);
        if (match) {
            const base = match[1].trim();
            expanded.push(base);
            for (const v of match[2].split('/')) expanded.push(`${base} ${v}`);
            continue;
        }

        expanded.push(item);
    }
    return [...new Set(expanded)].sort();
}

function extractFlatList(itemsData: Record<string, SheetMatrix>, keys: string[], skipFirst: boolean, checkEveryColumn: boolean): string[] {
    const opts: string[] = [];
    keys.forEach((key) => {
        const matrix = itemsData[key];
        if (Array.isArray(matrix)) {
            matrix.forEach((row, idx) => {
                if (skipFirst && idx === 0) return;
                if (Array.isArray(row)) {
                    const inc = checkEveryColumn ? 1 : 2;
                    for (let i = 0; i < row.length; i += inc) {
                        const cell = row[i];
                        if (cell && cell !== '----' && typeof cell === 'string') opts.push(cell.trim());
                    }
                }
            });
        }
    });
    return [...new Set(opts)];
}

function extractStateValues(itemsData: Record<string, SheetMatrix>, keys: string[]): Record<string, string> {
    const map: Record<string, string> = {};
    keys.forEach((key) => {
        const matrix = itemsData[key];
        if (Array.isArray(matrix)) {
            matrix.forEach((row, idx) => {
                if (idx === 0) return;
                if (Array.isArray(row)) {
                    for (let i = 0; i < row.length; i += 2) {
                        const name = row[i];
                        const stateVal = row[i + 1];
                        if (name && name !== '----' && typeof name === 'string' && stateVal && stateVal !== '----' && typeof stateVal === 'string') {
                            map[name.trim()] = stateVal.trim();
                        }
                    }
                }
            });
        }
    });
    return map;
}

function spreadsheetIdFromUrl(url: string | undefined, fallback: string): string {
    if (url) {
        const m = url.match(/\/(?:spreadsheets|document)\/d\/([^/]+)/);
        if (m) return m[1];
    }
    return fallback;
}

async function syncDatasetsFromGoogleSheets(db: D1Database): Promise<{ lastUpdated: string; updatedFiles: string[] }> {
    const startedAt = Date.now();
    const cfg = await getAppState<Record<string, unknown>>(db, 'config', {});
    const docId = spreadsheetIdFromUrl(cfg.doc1_url as string | undefined, SYNC_DEFAULT_IDS.doc1);
    const templatesId = spreadsheetIdFromUrl(cfg.templates_url as string | undefined, SYNC_DEFAULT_IDS.templates);
    const carsId = spreadsheetIdFromUrl(cfg.cars_url as string | undefined, SYNC_DEFAULT_IDS.cars);
    const managerId = spreadsheetIdFromUrl(cfg.manager_url as string | undefined, SYNC_DEFAULT_IDS.manager);

    const fetchBook = async (spreadsheetId: string, titles: string[], opts: { formatted: boolean; templateDates: boolean }): Promise<Record<string, SheetMatrix>> => {
        const entries = await Promise.all(titles.map(async (title) => {
            const matrix = await fetchSheetMatrix(spreadsheetId, title, opts);
            return [SYNC_STORE_KEYS[title] || title, matrix] as const;
        }));
        return Object.fromEntries(entries);
    };

    const [policyRes, templatesData, itemsData, managerSheets] = await Promise.all([
        fetchWithTimeout(`https://docs.google.com/document/d/${docId}/export?format=txt`),
        fetchBook(templatesId, SYNC_TEMPLATES_TITLES, { formatted: false, templateDates: true }),
        fetchBook(carsId, SYNC_CARS_TITLES, { formatted: false, templateDates: false }),
        fetchBook(managerId, SYNC_MANAGER_TITLES, { formatted: true, templateDates: false }),
    ]);
    if (!policyRes.ok) {
        throw new Error(`Failed to fetch policy document (HTTP ${policyRes.status})`);
    }
    const policyText = await policyRes.text();
    if (!policyText.trim()) {
        throw new Error('Policy document came back empty');
    }

    const managerData: Record<string, { name: string; price: string }[]> = {};
    for (const [sheetName, rows] of Object.entries(managerSheets)) {
        const services: { name: string; price: string }[] = [];
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            if (Array.isArray(row) && row.length >= 2 && row[0]) {
                services.push({
                    name: String(row[0]).trim(),
                    price: row[1] === null || row[1] === undefined ? '' : String(row[1]).trim(),
                });
            }
        }
        if (services.length > 0) managerData[sheetName] = services;
    }

    const carNameChanges = extractCarNameChanges(itemsData);
    const cars = [
        ...new Set(
            extractFlatList(itemsData, ['CARS', 'BOATSPLANESHELICOPTERS', 'MOTORCYCLES'], true, false)
                .map((name) => resolveCarName(name, carNameChanges))
                .concat(Object.values(carNameChanges))
        ),
    ];
    const items = expandBracketedItems(extractFlatList(itemsData, ['ITEMS'], true, true));
    const clothing = extractClothing(itemsData);
    const carStateValues = extractStateValues(itemsData, ['CARS', 'BOATSPLANESHELICOPTERS', 'MOTORCYCLES']);

    for (const v of ['a car', 'a motorbike', 'a bike', 'a motorcycle', 'a plane', 'a helicopter', 'a boat', 'an electric car']) {
        if (!cars.includes(v)) cars.push(v);
    }
    if (!items.includes('seeds')) items.push('seeds');

    // Sanity guards: gviz silently falls back to the first sheet when a tab
    // title doesn't match, and a renamed tab would otherwise overwrite good
    // data with a wrong/empty extraction. Abort instead of writing.
    if (cars.length < 10) throw new Error(`Extracted car list is unexpectedly small (${cars.length}) — a sheet tab title may have changed`);
    if (items.length < 10) throw new Error(`Extracted item list is unexpectedly small (${items.length}) — a sheet tab title may have changed`);
    if (Object.keys(managerData).length < 1) throw new Error('No manager services extracted — a sheet tab title may have changed');

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const parsedItems = {
        cars: cars.sort(),
        carStateValues,
        carNameChanges,
        items: items.sort(),
        clothing: clothing.sort(),
        lastUpdated: nowIso,
    };

    const files: Record<string, unknown> = {
        'policy.json': { LifeInvader_Internal_Policy: policyText },
        'manager.json': managerData,
        'templates.json': templatesData,
        'items.json': itemsData,
        'parsed_items.json': parsedItems,
    };

    const batch: D1PreparedStatement[] = [];
    for (const [filename, content] of Object.entries(files)) {
        batch.push(...buildDatasetWriteBatch(db, filename, JSON.stringify(content), nowIso));
    }
    batch.push(
        db
            .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('global_sync_last_ts', ?)")
            .bind(JSON.stringify(now)),
        db
            .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('last_dataset_updated_at', ?)")
            .bind(JSON.stringify(nowIso))
    );
    await db.batch(batch);

    console.log(JSON.stringify({
        message: 'native sync complete',
        durationMs: Date.now() - startedAt,
        cars: parsedItems.cars.length,
        items: parsedItems.items.length,
        clothing: parsedItems.clothing.length,
        templateSheets: Object.keys(templatesData).length,
        managerSheets: Object.keys(managerData).length,
    }));
    return { lastUpdated: nowIso, updatedFiles: Object.keys(files) };
}

async function syncSupervisorFromGoogleSheets(db: D1Database): Promise<{ lastUpdated: string; totalQuestions: number; counts: Record<string, number> }> {
    const startedAt = Date.now();
    const cfg = await getAppState<Record<string, unknown>>(db, 'config', {});
    const supervisorId = spreadsheetIdFromUrl(cfg.supervisor_url as string | undefined, SYNC_DEFAULT_IDS.supervisor);

    const entries = await Promise.all(
        SYNC_SUPERVISOR_TITLES.map(async (title) => {
            const matrix = await fetchSheetMatrix(supervisorId, title, { formatted: true, templateDates: false });
            return [title, matrix] as const;
        })
    );

    const supervisorData: Record<string, { question: string; answer: string; category: string }[]> = {};
    const counts: Record<string, number> = {};
    for (const [sheetName, rows] of entries) {
        const questions: { question: string; answer: string; category: string }[] = [];
        if (Array.isArray(rows) && rows.length >= 2) {
            const header = rows[0].map((c) => (c === null || c === undefined ? '' : String(c).trim().toUpperCase()));
            const qIdx = header.indexOf('QUESTION') >= 0 ? header.indexOf('QUESTION') : 0;
            const aIdx = header.indexOf('ANSWER') >= 0 ? header.indexOf('ANSWER') : 1;
            const cIdx = header.indexOf('CATEGORY') >= 0 ? header.indexOf('CATEGORY') : 2;
            for (let i = 1; i < rows.length; i++) {
                const row = rows[i];
                if (!Array.isArray(row)) continue;
                const q = row[qIdx] === null || row[qIdx] === undefined ? '' : String(row[qIdx]).trim();
                const a = row[aIdx] === null || row[aIdx] === undefined ? '' : String(row[aIdx]).trim();
                const c = row[cIdx] === null || row[cIdx] === undefined ? '' : String(row[cIdx]).trim();
                if (q && a) questions.push({ question: q, answer: a, category: c });
            }
        }
        supervisorData[sheetName] = questions;
        counts[sheetName] = questions.length;
    }

    const totalQuestions = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (totalQuestions < 1) {
        throw new Error('No supervisor questions extracted — a sheet tab title may have changed');
    }

    const nowIso = new Date().toISOString();
    const batch = buildDatasetWriteBatch(db, 'supervisor.json', JSON.stringify(supervisorData), nowIso);
    await db.batch(batch);

    console.log(JSON.stringify({
        message: 'supervisor sync complete',
        durationMs: Date.now() - startedAt,
        totalQuestions,
        counts,
    }));
    return { lastUpdated: nowIso, totalQuestions, counts };
}

type CopyPasteEntry = {
    title: string;
    text: string;
    category?: string;
    additions?: string[];
    exclusions?: string[];
    offsetHours?: number;
};

function parseCopyPasteGvizRows(rows: SheetMatrix, fallbackPrefix = 'Snippet'): CopyPasteEntry[] {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const firstRow = Array.isArray(rows[0]) ? rows[0] : [];
    const header = firstRow.map((c) => (c === null || c === undefined ? '' : String(c).trim().toUpperCase()));
    const findCol = (aliases: string[]) => header.findIndex((h) => aliases.includes(h));
    const splitList = (val: SheetCell | undefined) =>
        val === null || val === undefined
            ? []
            : String(val).trim().split(/\s*\|\|\s*|\r?\n/).map((s) => s.trim()).filter(Boolean);

    let titleIdx = findCol(['TITLE', 'LABEL', 'HEADING', 'SHORTCUT', 'NAME']);
    let textIdx = findCol(['TEXT', 'TEMPLATE', 'MESSAGE', 'CONTENT', 'BODY', 'COPY', 'SNIPPET', 'AD']);
    const catIdx = findCol(['CATEGORY', 'GROUP', 'TAG', 'SECTION']);
    const addIdx = findCol(['ADDITIONS', 'ADDITION', 'EXTRAS', 'EXTRA', 'ADD']);
    const exclIdx = findCol(['EXCLUSIONS', 'EXCLUSION', 'EXCLUDE', 'REMOVE', 'OMIT']);
    const offsetIdx = findCol(['OFFSET', 'HOURS', 'OFFSET_HOURS', 'UK_OFFSET', 'ADD_HOURS']);

    const hasHeader = textIdx >= 0 || titleIdx >= 0 || catIdx >= 0 || addIdx >= 0 || exclIdx >= 0 || offsetIdx >= 0;
    const startRow = hasHeader ? 1 : 0;
    if (!hasHeader) {
        titleIdx = firstRow.length <= 1 ? -1 : 0;
        textIdx = firstRow.length <= 1 ? 0 : 1;
    } else if (textIdx < 0) {
        textIdx = titleIdx === 0 ? 1 : 0;
    }

    const items: CopyPasteEntry[] = [];
    for (let i = startRow; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row)) continue;
        const text = row[textIdx] === null || row[textIdx] === undefined ? '' : String(row[textIdx]).trim();
        if (!text) continue;
        const rawTitle = titleIdx >= 0 && row[titleIdx] !== null && row[titleIdx] !== undefined ? String(row[titleIdx]).trim() : '';
        const item: CopyPasteEntry = { title: rawTitle || `${fallbackPrefix} ${items.length + 1}`, text };
        if (catIdx >= 0) {
            const c = row[catIdx] === null || row[catIdx] === undefined ? '' : String(row[catIdx]).trim();
            if (c) item.category = c;
        }
        if (addIdx >= 0) {
            const additions = splitList(row[addIdx]);
            if (additions.length > 0) item.additions = additions;
        }
        if (exclIdx >= 0) {
            const exclusions = splitList(row[exclIdx]);
            if (exclusions.length > 0) item.exclusions = exclusions;
        }
        if (offsetIdx >= 0 && row[offsetIdx] !== null && row[offsetIdx] !== undefined && String(row[offsetIdx]).trim() !== '') {
            const num = Number(String(row[offsetIdx]).trim());
            if (Number.isFinite(num)) item.offsetHours = num;
        }
        items.push(item);
    }
    return items;
}

async function fetchSheetMatrixFromUrl(url: string): Promise<SheetMatrix> {
    const idMatch = url.match(/\/spreadsheets\/d\/([^/]+)/);
    if (!idMatch) {
        throw new Error('Invalid Copy/Paste Google Sheet URL');
    }
    const spreadsheetId = idMatch[1];
    const gidMatch = url.match(/[?&#]gid=(\d+)/);
    const gvizUrl = gidMatch
        ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:json&headers=1&gid=${encodeURIComponent(gidMatch[1])}`
        : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:json&headers=1`;
    const res = await fetchWithTimeout(gvizUrl);
    if (!res.ok) {
        throw new Error(`Failed to fetch Copy/Paste sheet (HTTP ${res.status})`);
    }
    const text = await res.text();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) {
        throw new Error('Unexpected response from Copy/Paste Google Sheet');
    }
    const payload = JSON.parse(text.slice(start, end + 1)) as { table?: GvizTable };
    const table = payload.table;
    if (!table || !Array.isArray(table.rows)) {
        throw new Error('Unexpected gviz table for Copy/Paste sheet');
    }
    const labelRow: SheetCell[] = (table.cols || []).map((c) => coerceLabelCell(c.label));
    const rows: SheetMatrix = table.rows.map((r) => (r.c || []).map((cell) => jsonCellValue(cell, true, false)));
    return trimSheetMatrix([labelRow, ...rows]);
}

async function syncCopyPasteFromGoogleSheets(
    db: D1Database
): Promise<{ lastUpdated: string; totalItems: number; skipped?: boolean; message?: string }> {
    const cfg = await getAppState<Record<string, unknown>>(db, 'config', {});
    const copyPasteUrl = typeof cfg.copy_paste_url === 'string' ? cfg.copy_paste_url.trim() : '';
    const nowIso = new Date().toISOString();
    if (!copyPasteUrl) {
        return {
            skipped: true,
            lastUpdated: nowIso,
            totalItems: 0,
            message: 'Copy/Paste sheet URL is not configured yet.',
        };
    }

    const startedAt = Date.now();
    const matrix = await fetchSheetMatrixFromUrl(copyPasteUrl);
    const items = parseCopyPasteGvizRows(matrix);
    const copyPasteData: Record<string, CopyPasteEntry[]> = items.length > 0 ? { 'Copy/Paste': items } : {};

    const batch = buildDatasetWriteBatch(db, 'copy_paste.json', JSON.stringify(copyPasteData), nowIso);
    await db.batch(batch);

    console.log(JSON.stringify({
        message: 'copy_paste sync complete',
        durationMs: Date.now() - startedAt,
        totalItems: items.length,
    }));
    return { lastUpdated: nowIso, totalItems: items.length };
}

function getBearerToken(request: Request): string | null {
    const auth = request.headers.get('Authorization');
    if (!auth) return null;
    const token = auth.replace(/^Bearer /i, '').trim();
    return token || null;
}

async function getValidSession(
    request: Request,
    db: D1Database,
    ctx: ExecutionContext
): Promise<SessionRow | null> {
    const token = getBearerToken(request);
    if (!token) return null;

    const session = await db
        .prepare('SELECT * FROM sessions WHERE token = ?')
        .bind(token)
        .first<SessionRow>();

    if (!session) return null;

    const now = Date.now();
    const expired =
        now - session.created_at > SESSION_MAX_AGE_MS ||
        now - session.last_seen_at > SESSION_INACTIVE_MS;

    if (expired) {
        ctx.waitUntil(db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run());
        return null;
    }

    // Throttle last_seen_at updates to minimize D1 write quota usage
    if (now - session.last_seen_at > SESSION_TOUCH_INTERVAL_MS) {
        ctx.waitUntil(
            db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?').bind(now, token).run()
        );
    }

    return session;
}

async function sendDiscordWebhook(webhookUrl: string | undefined, payload: unknown): Promise<void> {
    if (!webhookUrl) return;
    try {
        const res = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.error(JSON.stringify({ message: 'discord webhook error', status: res.status, detail: errText.slice(0, 200) }));
        }
    } catch (err) {
        console.error(JSON.stringify({ message: 'discord webhook failed', error: err instanceof Error ? err.message : String(err) }));
    }
}

async function cleanupStaleRecords(db: D1Database): Promise<void> {
    const now = Date.now();
    const createdCutoff = now - SESSION_MAX_AGE_MS;
    const inactiveCutoff = now - SESSION_INACTIVE_MS;
    const rateCutoff = now - IP_COOLDOWN_MS;

    await db.batch([
        db.prepare('DELETE FROM sessions WHERE created_at < ? OR last_seen_at < ?').bind(createdCutoff, inactiveCutoff),
        db.prepare("DELETE FROM rate_limits WHERE kind != 'login_fail' AND last_ts < ?").bind(rateCutoff),
        db.prepare("DELETE FROM rate_limits WHERE kind = 'login_fail' AND block_expiry < ? AND last_ts < ?").bind(now, rateCutoff),
    ]);
}

async function handleApiRequest(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
    subpath: string
): Promise<Response> {
    const method = request.method;
    const ip = getClientIP(request);
    const db = env.DB;

    if (method === 'OPTIONS') {
        return new Response(null, { status: 204 });
    }

    // ── GET /health ──
    if (subpath === '/health' && method === 'GET') {
        const maintenance = await getCachedMaintenance(request, db, ctx);
        return jsonResponse({
            ok: true,
            time: Date.now(),
            apiVersion: SERVER_API_VERSION,
            maintenance,
        });
    }

    // ── POST /login ──
    if (subpath === '/login' && method === 'POST') {
        const body = await readJsonBody(request);
        const pin = String(body.pin ?? '').trim();
        if (!pin || pin.length !== 4) {
            return jsonResponse({ error: 'PIN must be 4 digits' }, 400);
        }

        const now = Date.now();
        const failRow = await db
            .prepare("SELECT * FROM rate_limits WHERE ip = ? AND kind = 'login_fail'")
            .bind(ip)
            .first<RateLimitRow>();

        const failData = failRow || {
            ip,
            kind: 'login_fail',
            count: 0,
            block_expiry: 0,
            next_block_ms: 60000,
            last_ts: 0,
        };

        if (failData.block_expiry > now) {
            const diff = Math.ceil((failData.block_expiry - now) / 1000);
            return jsonResponse({ error: `Too many attempts. Blocked for ${diff}s.` }, 429);
        }

        const user = await db.prepare('SELECT * FROM users WHERE pin = ?').bind(pin).first<UserRow>();

        if (user) {
            const token = generateSecureToken();
            const role = user.role || 'user';
            const suspended = Boolean(user.suspended);
            const suspendReason = user.suspend_reason || '';

            // Single-session rule + reset failures + record login cooldown
            await db.batch([
                db.prepare('DELETE FROM sessions WHERE pin = ?').bind(user.pin),
                db
                    .prepare(
                        'INSERT INTO sessions (token, pin, role, name, ip, created_at, last_seen_at, suspended, suspend_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
                    )
                    .bind(token, user.pin, role, user.name, ip, now, now, suspended ? 1 : 0, suspendReason),
                db.prepare("DELETE FROM rate_limits WHERE ip = ? AND kind = 'login_fail'").bind(ip),
                db
                    .prepare(
                        "INSERT OR REPLACE INTO rate_limits (ip, kind, count, block_expiry, next_block_ms, last_ts) VALUES (?, 'login_cooldown', 1, 0, 0, ?)"
                    )
                    .bind(ip, now),
            ]);

            // Update location asynchronously using Cloudflare request.cf metadata
            const loc = getLocationFromCF(request, ip);
            const prevLoc =
                user.current_location && user.current_location !== loc
                    ? user.current_location
                    : user.previous_location || '';

            ctx.waitUntil(
                db
                    .prepare('UPDATE users SET previous_location = ?, current_location = ?, last_login_ip = ? WHERE pin = ?')
                    .bind(prevLoc, loc, ip, user.pin)
                    .run()
            );

            return jsonResponse({
                token,
                name: user.name,
                role,
                suspended,
                suspendReason,
            });
        }

        // Login failure progression: 5 -> 1m, 6 -> 5m, 7+ -> +5m each
        const nextCount = failData.count + 1;
        let blockExpiry = failData.block_expiry;
        let nextBlockMs = failData.next_block_ms || 60000;
        let errorMsg = 'Invalid PIN';

        if (nextCount >= 5) {
            blockExpiry = now + nextBlockMs;
            const blockedMins = Math.round(nextBlockMs / 60000);
            errorMsg = `Too many failed attempts. Blocked for ${blockedMins}m.`;
            nextBlockMs = nextCount === 5 ? 5 * 60 * 1000 : nextBlockMs + 5 * 60 * 1000;
        }

        await db
            .prepare(
                "INSERT OR REPLACE INTO rate_limits (ip, kind, count, block_expiry, next_block_ms, last_ts) VALUES (?, 'login_fail', ?, ?, ?, ?)"
            )
            .bind(ip, nextCount, blockExpiry, nextBlockMs, now)
            .run();

        return jsonResponse({ error: errorMsg }, 401);
    }

    // ── POST /register ──
    if (subpath === '/register' && method === 'POST') {
        const maintenance = await getAppState<boolean>(db, 'maintenance', false);
        if (maintenance) {
            return jsonResponse({ error: 'Registration is temporarily closed for maintenance.' }, 503);
        }

        const body = await readJsonBody(request);
        const discordUsername = String(body.discord_username ?? '').trim();
        const howFound = String(body.how_found ?? '').trim() || 'Not specified';
        if (!discordUsername) {
            return jsonResponse({ error: 'Discord username is required' }, 400);
        }

        const now = Date.now();
        const [loginCooldown, regCooldown] = await Promise.all([
            db
                .prepare("SELECT last_ts FROM rate_limits WHERE ip = ? AND kind = 'login_cooldown'")
                .bind(ip)
                .first<{ last_ts: number }>(),
            db
                .prepare("SELECT last_ts FROM rate_limits WHERE ip = ? AND kind = 'register_cooldown'")
                .bind(ip)
                .first<{ last_ts: number }>(),
        ]);

        if (loginCooldown && now - loginCooldown.last_ts < IP_COOLDOWN_MS) {
            return jsonResponse(
                { error: 'This device recently logged in. Registration is locked for 6 hours.' },
                429
            );
        }

        if (regCooldown && now - regCooldown.last_ts < IP_COOLDOWN_MS) {
            const remainMin = Math.ceil((IP_COOLDOWN_MS - (now - regCooldown.last_ts)) / 60000);
            return jsonResponse(
                { error: `Registration cooldown active. Try again in ${remainMin} minutes.` },
                429
            );
        }

        await db
            .prepare(
                "INSERT OR REPLACE INTO rate_limits (ip, kind, count, block_expiry, next_block_ms, last_ts) VALUES (?, 'register_cooldown', 1, 0, 0, ?)"
            )
            .bind(ip, now)
            .run();

        ctx.waitUntil(
            sendDiscordWebhook(env.DISCORD_WEBHOOK, {
                embeds: [
                    {
                        title: 'New Registration Request',
                        color: 0x5865f2,
                        fields: [
                            { name: 'Discord Username', value: discordUsername, inline: true },
                            { name: 'How they found the site', value: howFound, inline: true },
                            { name: 'IP Address', value: `\`${ip}\``, inline: true },
                            {
                                name: 'Timestamp',
                                value: new Date(now).toLocaleString('en-US', {
                                    timeZone: 'Asia/Kolkata',
                                    timeZoneName: 'short',
                                }),
                                inline: false,
                            },
                        ],
                        footer: { text: 'LifeInvader Auth System' },
                        timestamp: new Date(now).toISOString(),
                    },
                ],
            })
        );

        return jsonResponse({
            success: true,
            message: 'Registration request sent! An admin will review your request shortly.',
        });
    }

    // ── GET /validate ──
    if (subpath === '/validate' && method === 'GET') {
        const session = await getValidSession(request, db, ctx);
        if (!session) return jsonResponse({ error: 'Invalid session' }, 401);

        const [maintenance, alert] = await Promise.all([
            getAppState<boolean>(db, 'maintenance', false),
            getAppState<GlobalAlert>(db, 'global_alert', null),
        ]);

        return jsonResponse({
            valid: true,
            name: session.name,
            role: session.role,
            suspended: Boolean(session.suspended),
            suspendReason: session.suspend_reason || '',
            maintenance,
            alert,
        });
    }

    // ── GET /sync/status (Global) ──
    if (subpath === '/sync/status' && method === 'GET') {
        const snapshot = await fetchSyncStatus(db, ctx);
        const diff = Date.now() - Number(snapshot.lastSyncTs || 0);
        const remaining = diff < SYNC_COOLDOWN_MS ? Math.ceil((SYNC_COOLDOWN_MS - diff) / 1000) : 0;

        return jsonResponse({
            lastUpdated: snapshot.lastUpdated,
            remaining,
            reloadTimestamp: Number(snapshot.reloadTs || 0),
            apiVersion: SERVER_API_VERSION,
        });
    }

    // ── POST /admin/ingest-data (Secret-authenticated sync upload for GitHub Actions / CLI) ──
    if (subpath === '/admin/ingest-data' && method === 'POST') {
        if (!env.SYNC_SECRET) {
            return jsonResponse({ error: 'SYNC_SECRET is not configured on this Worker.' }, 503);
        }
        const providedSecret = request.headers.get('X-Sync-Secret') || '';
        if (!providedSecret || !(await timingSafeSecretEqual(providedSecret, env.SYNC_SECRET))) {
            return jsonResponse({ error: 'Unauthorized sync secret' }, 403);
        }

        const body = await readJsonBody(request);
        const files = body.files;
        if (!files || typeof files !== 'object') {
            return jsonResponse({ error: 'Payload must contain a "files" object' }, 400);
        }

        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        const batch: D1PreparedStatement[] = [];
        const updatedFiles: string[] = [];

        let parsedLastUpdated = nowIso;
        for (const [filename, content] of Object.entries(files as Record<string, unknown>)) {
            if (!ALLOWED_DATASETS.has(filename)) continue;
            const serialized = typeof content === 'string' ? content : JSON.stringify(content);
            if (filename === 'parsed_items.json') {
                if (content && typeof content === 'object' && 'lastUpdated' in content && typeof (content as { lastUpdated?: unknown }).lastUpdated === 'string') {
                    parsedLastUpdated = (content as { lastUpdated: string }).lastUpdated;
                } else if (typeof content === 'string') {
                    try {
                        const parsed = JSON.parse(content) as { lastUpdated?: unknown };
                        if (typeof parsed.lastUpdated === 'string') parsedLastUpdated = parsed.lastUpdated;
                    } catch {
                        // fallback to nowIso
                    }
                }
            }
            batch.push(...buildDatasetWriteBatch(db, filename, serialized, nowIso));
            updatedFiles.push(filename);
        }

        if (batch.length === 0) {
            return jsonResponse({ error: 'No recognized dataset files provided' }, 400);
        }

        batch.push(
            db
                .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('global_sync_last_ts', ?)")
                .bind(JSON.stringify(now)),
            db
                .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('last_dataset_updated_at', ?)")
                .bind(JSON.stringify(parsedLastUpdated))
        );

        await db.batch(batch);
        console.log(JSON.stringify({ message: 'ingested datasets', count: updatedFiles.length, files: updatedFiles }));
        return jsonResponse({ success: true, updatedFiles, lastUpdated: parsedLastUpdated });
    }

    // ── All remaining routes require an authenticated session ──
    const session = await getValidSession(request, db, ctx);
    if (!session) {
        return jsonResponse({ error: 'Login required' }, 401);
    }
    const isAdmin = session.role === 'admin';

    // ── GET /data/:file ──
    if (subpath.startsWith('/data/') && method === 'GET') {
        const maintenance = await getAppState<boolean>(db, 'maintenance', false);
        if (maintenance) {
            return jsonResponse(
                { error: 'Server is under maintenance. Please use cached data.', maintenance: true },
                503
            );
        }

        const filename = subpath.slice('/data/'.length);
        if (!ALLOWED_DATASETS.has(filename)) {
            return jsonResponse({ error: 'File not found' }, 404);
        }

        const dataset = await getDataset(db, filename);
        if (!dataset) {
            return jsonResponse({ error: 'File not found' }, 404);
        }

        return new Response(dataset.content, {
            status: 200,
            headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
            },
        });
    }

    // ── POST /sync/supervisor ──
    if (subpath === '/sync/supervisor' && method === 'POST') {
        const maintenance = await getAppState<boolean>(db, 'maintenance', false);
        if (maintenance) {
            return jsonResponse({ error: 'Sync is disabled during maintenance.', maintenance: true }, 503);
        }

        const now = Date.now();
        const SUPERVISOR_SYNC_COOLDOWN_MS = 15 * 1000;
        const lastTs = await getAppState<number>(db, 'supervisor_sync_last_ts', 0);
        if (!isAdmin && now - lastTs < SUPERVISOR_SYNC_COOLDOWN_MS) {
            const remaining = Math.ceil((SUPERVISOR_SYNC_COOLDOWN_MS - (now - lastTs)) / 1000);
            return jsonResponse({ error: `Supervisor sync cooldown active. Wait ${remaining}s.`, remaining }, 429);
        }

        await setAppState(db, 'supervisor_sync_last_ts', now);
        try {
            const result = await syncSupervisorFromGoogleSheets(db);
            return jsonResponse({
                success: true,
                ...result,
                message: 'Supervisor questions synced.',
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ message: 'supervisor sync failed', error: message }));
            return jsonResponse({ error: `Supervisor sync failed: ${message}` }, 502);
        }
    }

    // ── POST /sync/copy-paste ──
    if (subpath === '/sync/copy-paste' && method === 'POST') {
        const maintenance = await getAppState<boolean>(db, 'maintenance', false);
        if (maintenance) {
            return jsonResponse({ error: 'Sync is disabled during maintenance.', maintenance: true }, 503);
        }

        const now = Date.now();
        const COPY_PASTE_SYNC_COOLDOWN_MS = 15 * 1000;
        const lastTs = await getAppState<number>(db, 'copy_paste_sync_last_ts', 0);
        if (!isAdmin && now - lastTs < COPY_PASTE_SYNC_COOLDOWN_MS) {
            const remaining = Math.ceil((COPY_PASTE_SYNC_COOLDOWN_MS - (now - lastTs)) / 1000);
            return jsonResponse({ error: `Copy/Paste sync cooldown active. Wait ${remaining}s.`, remaining }, 429);
        }

        await setAppState(db, 'copy_paste_sync_last_ts', now);
        try {
            const result = await syncCopyPasteFromGoogleSheets(db);
            return jsonResponse({
                success: true,
                ...result,
                message: result.message || 'Copy/Paste snippets synced.',
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ message: 'copy_paste sync failed', error: message }));
            return jsonResponse({ error: `Copy/Paste sync failed: ${message}` }, 502);
        }
    }

    // ── POST /sync ──
    if (subpath === '/sync' && method === 'POST') {
        const maintenance = await getAppState<boolean>(db, 'maintenance', false);
        if (maintenance) {
            return jsonResponse({ error: 'Sync is disabled during maintenance.', maintenance: true }, 503);
        }

        const now = Date.now();
        const lastSyncTs = await getAppState<number>(db, 'global_sync_last_ts', 0);
        if (!isAdmin && now - lastSyncTs < SYNC_COOLDOWN_MS) {
            const remaining = Math.ceil((SYNC_COOLDOWN_MS - (now - lastSyncTs)) / 1000);
            return jsonResponse({ error: `Global cooldown active. Wait ${remaining}s.`, remaining }, 429);
        }

        // Reserve the cooldown slot up front so parallel clicks can't
        // start overlapping syncs, then sync natively in this Worker:
        // fetch the Google Sheets, extract, and write D1 (no GitHub
        // Actions run involved). Errors surface immediately to the caller.
        await setAppState(db, 'global_sync_last_ts', now);
        try {
            const { lastUpdated, updatedFiles } = await syncDatasetsFromGoogleSheets(db);
            return jsonResponse({
                success: true,
                lastUpdated,
                updatedFiles,
                message: 'Sync complete.',
            });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ message: 'native sync failed', error: message }));
            return jsonResponse({ error: `Sync failed: ${message}` }, 502);
        }
    }

    // ── POST /report ──
    if (subpath === '/report' && method === 'POST') {
        const body = await readJsonBody(request);
        const message = String(body.message ?? '').trim();
        const title = String(body.title ?? '').trim() || 'General Feedback';
        const type = String(body.type ?? '');

        if (!message) return jsonResponse({ error: 'Message is required' }, 400);

        ctx.waitUntil(
            sendDiscordWebhook(env.DISCORD_WEBHOOK, {
                embeds: [
                    {
                        author: { name: `Reporter: ${session.name}` },
                        title: `Bug Report: ${title}`,
                        description: message,
                        color: type === 'critical' ? 15158332 : 3066993,
                        fields: [
                            { name: 'Reporter PIN', value: session.pin, inline: true },
                            { name: 'Role', value: session.role || 'user', inline: true },
                        ],
                        timestamp: new Date().toISOString(),
                    },
                ],
            })
        );

        return jsonResponse({ success: true });
    }

    // ── GET /notes ──
    if (subpath === '/notes' && method === 'GET') {
        const row = await db
            .prepare('SELECT content FROM notes WHERE user_name = ?')
            .bind(session.name)
            .first<{ content: string }>();
        return jsonResponse({ notes: row?.content || '' });
    }

    // ── POST /notes ──
    if (subpath === '/notes' && method === 'POST') {
        const body = await readJsonBody(request);
        const notes = String(body.notes ?? '');
        await db
            .prepare('INSERT OR REPLACE INTO notes (user_name, content, updated_at) VALUES (?, ?, ?)')
            .bind(session.name, notes, Date.now())
            .run();
        return jsonResponse({ success: true });
    }

    // ── GET /preferences ──
    if (subpath === '/preferences' && method === 'GET') {
        const row = await db
            .prepare('SELECT prefs_json FROM preferences WHERE user_name = ?')
            .bind(session.name)
            .first<{ prefs_json: string }>();
        let prefs: Record<string, unknown> = {};
        if (row?.prefs_json) {
            try {
                prefs = JSON.parse(row.prefs_json) as Record<string, unknown>;
            } catch {
                prefs = {};
            }
        }
        return jsonResponse({ prefs });
    }

    // ── POST /preferences ──
    if (subpath === '/preferences' && method === 'POST') {
        const body = await readJsonBody(request);
        if (!body.prefs || typeof body.prefs !== 'object') {
            return jsonResponse({ error: 'Invalid prefs payload' }, 400);
        }
        await db
            .prepare('INSERT OR REPLACE INTO preferences (user_name, prefs_json, updated_at) VALUES (?, ?, ?)')
            .bind(session.name, JSON.stringify(body.prefs), Date.now())
            .run();
        return jsonResponse({ success: true });
    }

    // ── GET /messages/users (admin) ──
    if (subpath === '/messages/users' && method === 'GET') {
        if (!isAdmin) return jsonResponse({ error: 'Admin access required' }, 403);

        const threadsResult = await db
            .prepare(
                `SELECT
                    m.thread_user AS name,
                    SUM(CASE WHEN m.recipient = ? AND m.read = 0 THEN 1 ELSE 0 END) AS unread,
                    MAX(m.ts) AS lastTs
                 FROM messages m
                 GROUP BY m.thread_user
                 ORDER BY lastTs DESC`
            )
            .bind(session.name)
            .all<{ name: string; unread: number; lastTs: number }>();

        const usersList = await Promise.all(
            (threadsResult.results || []).map(async (t) => {
                const last = await db
                    .prepare('SELECT text FROM messages WHERE thread_user = ? ORDER BY ts DESC, id DESC LIMIT 1')
                    .bind(t.name)
                    .first<{ text: string }>();
                return {
                    name: t.name,
                    unread: Number(t.unread || 0),
                    lastMessage: last?.text || '',
                    lastTs: Number(t.lastTs || 0),
                };
            })
        );

        return jsonResponse({ users: usersList });
    }

    // ── GET /messages ──
    if (subpath === '/messages' && method === 'GET') {
        const url = new URL(request.url);
        let threadUser: string;
        if (isAdmin) {
            const qUser = url.searchParams.get('user');
            if (!qUser) return jsonResponse({ error: 'Specify ?user=Name' }, 400);
            threadUser = qUser;
        } else {
            threadUser = session.name;
        }

        const result = await db
            .prepare('SELECT id, thread_user, sender, recipient, text, ts, read FROM messages WHERE thread_user = ? ORDER BY ts ASC, id ASC')
            .bind(threadUser)
            .all<MessageRow>();

        const rows = result.results || [];
        const hasUnread = rows.some((m) => m.recipient === session.name && m.read === 0);
        if (hasUnread) {
            await db
                .prepare('UPDATE messages SET read = 1 WHERE thread_user = ? AND recipient = ? AND read = 0')
                .bind(threadUser, session.name)
                .run();
        }

        const messages = rows.map((m) => ({
            from: m.sender,
            to: m.recipient,
            text: m.text,
            ts: m.ts,
            read: m.recipient === session.name ? true : Boolean(m.read),
        }));

        return jsonResponse({ messages });
    }

    // ── POST /messages/send ──
    if (subpath === '/messages/send' && method === 'POST') {
        const body = await readJsonBody(request);
        const text = String(body.text ?? '').trim();
        const to = String(body.to ?? '').trim();

        if (!text) return jsonResponse({ error: 'Message text required' }, 400);

        let threadKey: string;
        if (isAdmin) {
            if (!to) return jsonResponse({ error: 'Recipient required' }, 400);
            threadKey = to;
        } else {
            threadKey = session.name;
        }

        const recipient = isAdmin ? threadKey : 'Admin';
        const ts = Date.now();

        await db.batch([
            db
                .prepare('INSERT INTO messages (thread_user, sender, recipient, text, ts, read) VALUES (?, ?, ?, ?, ?, 0)')
                .bind(threadKey, session.name, recipient, text, ts),
            db
                .prepare(
                    `DELETE FROM messages
                     WHERE thread_user = ?
                       AND id NOT IN (
                           SELECT id FROM messages WHERE thread_user = ? ORDER BY ts DESC, id DESC LIMIT ?
                       )`
                )
                .bind(threadKey, threadKey, MAX_MESSAGES_PER_THREAD),
        ]);

        return jsonResponse({
            success: true,
            message: {
                from: session.name,
                to: recipient,
                text,
                ts,
                read: false,
            },
        });
    }

    // ── Admin-only routes below ──
    if (!isAdmin) {
        return jsonResponse({ error: 'Admin access required' }, 403);
    }

    // ── GET /users ──
    if (subpath === '/users' && method === 'GET') {
        const result = await db.prepare('SELECT * FROM users').all<UserRow>();
        const users = (result.results || []).map((u) => ({
            name: u.name,
            pin: u.pin,
            role: u.role || 'user',
            suspended: Boolean(u.suspended),
            suspendReason: u.suspend_reason || '',
            currentLocation: u.current_location || '',
            previousLocation: u.previous_location || '',
            lastLoginIP: u.last_login_ip || '',
        }));
        return jsonResponse({ users });
    }

    // ── POST /users/add ──
    if (subpath === '/users/add' && method === 'POST') {
        const body = await readJsonBody(request);
        const name = String(body.name ?? '').trim();
        const pin = String(body.pin ?? '').trim();

        if (!name || !pin) return jsonResponse({ error: 'Name and PIN required' }, 400);
        if (!/^\d{4}$/.test(pin)) return jsonResponse({ error: 'PIN must be exactly 4 digits' }, 400);

        const existing = await db.prepare('SELECT pin FROM users WHERE pin = ?').bind(pin).first();
        if (existing) return jsonResponse({ error: 'PIN already in use' }, 409);

        await db
            .prepare("INSERT INTO users (pin, name, role) VALUES (?, ?, 'user')")
            .bind(pin, name)
            .run();

        return jsonResponse({ success: true, message: `User "${name}" added.` });
    }

    // ── POST /users/delete ──
    if (subpath === '/users/delete' && method === 'POST') {
        const body = await readJsonBody(request);
        const pin = String(body.pin ?? '').trim();
        if (pin === '7978') return jsonResponse({ error: 'Cannot delete admin' }, 400);

        const existing = await db.prepare('SELECT pin FROM users WHERE pin = ?').bind(pin).first();
        if (!existing) return jsonResponse({ error: 'User not found' }, 404);

        await db.batch([
            db.prepare('DELETE FROM users WHERE pin = ?').bind(pin),
            db.prepare('DELETE FROM sessions WHERE pin = ?').bind(pin),
        ]);

        return jsonResponse({ success: true });
    }

    // ── POST /users/suspend ──
    if (subpath === '/users/suspend' && method === 'POST') {
        const body = await readJsonBody(request);
        const pin = String(body.pin ?? '').trim();
        const reason = String(body.reason ?? '').trim();

        if (!pin) return jsonResponse({ error: 'PIN required' }, 400);
        if (pin === '7978') return jsonResponse({ error: 'Cannot suspend admin' }, 400);

        const user = await db.prepare('SELECT name FROM users WHERE pin = ?').bind(pin).first<{ name: string }>();
        if (!user) return jsonResponse({ error: 'User not found' }, 404);

        await db.batch([
            db.prepare('UPDATE users SET suspended = 1, suspend_reason = ? WHERE pin = ?').bind(reason, pin),
            db.prepare('DELETE FROM sessions WHERE pin = ?').bind(pin),
        ]);

        return jsonResponse({ success: true, message: `${user.name} has been suspended.` });
    }

    // ── POST /users/unsuspend ──
    if (subpath === '/users/unsuspend' && method === 'POST') {
        const body = await readJsonBody(request);
        const pin = String(body.pin ?? '').trim();
        if (!pin) return jsonResponse({ error: 'PIN required' }, 400);

        const user = await db.prepare('SELECT name FROM users WHERE pin = ?').bind(pin).first<{ name: string }>();
        if (!user) return jsonResponse({ error: 'User not found' }, 404);

        await db
            .prepare("UPDATE users SET suspended = 0, suspend_reason = '' WHERE pin = ?")
            .bind(pin)
            .run();

        return jsonResponse({ success: true, message: `${user.name} has been unsuspended.` });
    }

    // ── GET /sessions/active ──
    if (subpath === '/sessions/active' && method === 'GET') {
        const cutoff = Date.now() - ACTIVE_SESSION_WINDOW_MS;
        const result = await db
            .prepare('SELECT name, pin, role, ip, created_at, last_seen_at FROM sessions WHERE last_seen_at > ?')
            .bind(cutoff)
            .all<SessionRow>();

        const list = (result.results || []).map((s) => ({
            name: s.name,
            pin: s.pin,
            role: s.role,
            ip: s.ip,
            created: s.created_at,
            lastSeen: s.last_seen_at,
        }));

        return jsonResponse({ sessions: list });
    }

    // ── POST /admin/maintenance ──
    if (subpath === '/admin/maintenance' && method === 'POST') {
        const body = await readJsonBody(request);
        const enabled = Boolean(body.enabled);
        const cfg = await getAppState<Record<string, unknown>>(db, 'config', {});
        cfg.maintenance = enabled;
        await Promise.all([
            setAppState(db, 'maintenance', enabled),
            setAppState(db, 'config', cfg),
        ]);
        invalidateMaintenanceCache(new URL(request.url).origin, ctx);
        return jsonResponse({ success: true, maintenance: enabled });
    }

    // ── POST /admin/alert ──
    if (subpath === '/admin/alert' && method === 'POST') {
        const body = await readJsonBody(request);
        let alert: GlobalAlert = null;
        if (!body.clear) {
            const rawType = String(body.type ?? 'info');
            const type = (['success', 'warning', 'danger', 'info'].includes(rawType)
                ? rawType
                : 'info') as 'success' | 'warning' | 'danger' | 'info';
            const message = String(body.message ?? '').trim();
            if (!message) return jsonResponse({ error: 'Alert message is required' }, 400);
            alert = { type, message, ts: Date.now() };
        }

        const cfg = await getAppState<Record<string, unknown>>(db, 'config', {});
        cfg.globalAlert = alert;
        await Promise.all([
            setAppState(db, 'global_alert', alert),
            setAppState(db, 'config', cfg),
        ]);
        return jsonResponse({ success: true, alert });
    }

    // ── POST /admin/reload-all ──
    if (subpath === '/admin/reload-all' && method === 'POST') {
        const ts = Date.now();
        await setAppState(db, 'global_reload_ts', ts);
        return jsonResponse({ success: true, timestamp: ts });
    }

    // ── POST /admin/logout-all ──
    if (subpath === '/admin/logout-all' && method === 'POST') {
        const adminToken = getBearerToken(request) || '';
        const res = await db
            .prepare('DELETE FROM sessions WHERE token != ?')
            .bind(adminToken)
            .run();
        const count = res.meta?.changes ?? 0;
        return jsonResponse({ success: true, message: `Logged out ${count} session(s).` });
    }

    // ── GET /config ──
    if (subpath === '/config' && method === 'GET') {
        const cfg = await getAppState<Record<string, unknown>>(db, 'config', {
            doc1_url: '',
            templates_url: '',
            cars_url: '',
            manager_url: '',
            supervisor_url: '',
            copy_paste_url: '',
            last_updated: 'Never',
        });
        return jsonResponse({ config: cfg });
    }

    // ── POST /config ──
    if (subpath === '/config' && method === 'POST') {
        const body = await readJsonBody(request);
        const nowIso = new Date().toISOString();
        await db.batch([
            db
                .prepare("INSERT OR REPLACE INTO app_state (key, value_json) VALUES ('config', ?)")
                .bind(JSON.stringify(body)),
            ...buildDatasetWriteBatch(db, 'config.json', JSON.stringify(body), nowIso),
        ]);
        return jsonResponse({ success: true });
    }

    return jsonResponse({ error: 'Not found' }, 404);
}

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);

        if (url.pathname.startsWith('/api/auth/')) {
            const subpath = url.pathname.slice('/api/auth'.length);
            try {
                return await handleApiRequest(request, env, ctx, subpath);
            } catch (err) {
                console.error(
                    JSON.stringify({
                        message: 'unhandled api error',
                        path: url.pathname,
                        method: request.method,
                        error: err instanceof Error ? err.message : String(err),
                    })
                );
                return jsonResponse({ error: 'Internal server error' }, 500);
            }
        }

        // Static assets fallback (Workers Static Assets serves non-/api/* directly before reaching here)
        return env.ASSETS.fetch(request);
    },

    async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
        const jobs: Promise<unknown>[] = [
            cleanupStaleRecords(env.DB).catch((err) => {
                console.error(
                    JSON.stringify({
                        message: 'scheduled cleanup failed',
                        error: err instanceof Error ? err.message : String(err),
                    })
                );
            }),
        ];

        // The cron trigger fires hourly; run the native Sheets sync every
        // 6 hours (00/06/12/18 UTC), replacing the old GitHub Actions
        // schedule. The manual Sync DB button uses the same code path.
        const hour = new Date().getUTCHours();
        if (hour % 6 === 0) {
            jobs.push(
                syncDatasetsFromGoogleSheets(env.DB).catch((err) => {
                    console.error(
                        JSON.stringify({
                            message: 'scheduled sync failed',
                            error: err instanceof Error ? err.message : String(err),
                        })
                    );
                })
            );
        } else if (hour % 6 === 1) {
            jobs.push(
                syncSupervisorFromGoogleSheets(env.DB).catch((err) => {
                    console.error(
                        JSON.stringify({
                            message: 'scheduled supervisor sync failed',
                            error: err instanceof Error ? err.message : String(err),
                        })
                    );
                })
            );
        } else if (hour % 6 === 2) {
            jobs.push(
                syncCopyPasteFromGoogleSheets(env.DB).catch((err) => {
                    console.error(
                        JSON.stringify({
                            message: 'scheduled copy_paste sync failed',
                            error: err instanceof Error ? err.message : String(err),
                        })
                    );
                })
            );
        }

        ctx.waitUntil(Promise.all(jobs).then(() => {}));
    },
} satisfies ExportedHandler<Env>;
