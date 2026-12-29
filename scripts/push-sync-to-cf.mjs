#!/usr/bin/env node
/**
 * Downloads and parses Google Docs/Sheets spreadsheets (matching auth-server/server.js)
 * and pushes the parsed JSON datasets to the deployed Cloudflare Worker's
 * POST /api/auth/admin/ingest-data endpoint.
 *
 * Environment variables:
 *   CF_APP_URL   - Base URL of the deployed Cloudflare Worker (e.g. https://lifeinvader-ads.<subd>.workers.dev)
 *   SYNC_SECRET  - Shared secret matching `wrangler secret put SYNC_SECRET`
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const xlsx = require('xlsx');
const { extractCarNameChanges, resolveCarName } = require('../car_names');
const { extractClothing } = require('../clothing_data');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function formatGoogleUrl(url, type) {
    if (!url || typeof url !== 'string' || !url.includes('docs.google.com')) return url;
    if (url.includes('/export?')) return url;
    let base = url.split(/[?#]/)[0];
    if (base.endsWith('/')) base = base.slice(0, -1);
    if (base.endsWith('/edit')) base = base.slice(0, -5);
    return `${base}/export?format=${type}`;
}

async function fetchBuffer(url) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
    return Buffer.from(await res.arrayBuffer());
}

async function fetchText(url) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
    return await res.text();
}

function expandBracketedItems(items) {
    const expanded = [];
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
                const finalParts = [];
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

async function main() {
    const appUrl = (process.env.CF_APP_URL || '').replace(/\/$/, '');
    const syncSecret = process.env.SYNC_SECRET || '';
    if (!appUrl || !syncSecret) {
        throw new Error('CF_APP_URL and SYNC_SECRET environment variables are required.');
    }

    let conf = {};
    try {
        conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    } catch {
        conf = {};
    }

    const doc1Url =
        formatGoogleUrl(conf.doc1_url, 'txt') ||
        'https://docs.google.com/document/d/1P-q01QXzwQvz5zkNqngKiJrQUVXkJx1B6Rg8rOXsJxA/export?format=txt';
    const templatesUrl =
        formatGoogleUrl(conf.templates_url, 'xlsx') ||
        'https://docs.google.com/spreadsheets/d/1jtNsrDClzDFAEWkTi2xgzuCHKOWy5Rw0tt0XS1gy6PY/export?format=xlsx';
    const carsUrl =
        formatGoogleUrl(conf.cars_url, 'xlsx') ||
        'https://docs.google.com/spreadsheets/d/16EmEoyqlrmxRuPMSwWkxw80oEifwjjpe5AOqYhb70Yc/export?format=xlsx';
    const managerUrl =
        formatGoogleUrl(conf.manager_url, 'xlsx') ||
        'https://docs.google.com/spreadsheets/d/18-GQo3-KdcVHGJwlwa0TrmwkxLPmDDTHxDz4HR8FUAc/export?format=xlsx';
    const supervisorUrl =
        formatGoogleUrl(conf.supervisor_url, 'xlsx') ||
        'https://docs.google.com/spreadsheets/d/1nQDPv9U6jxYLVPSh0TH7esJkKLlg88IgoJjvbPFe2So/export?format=xlsx';
    const copyPasteUrl = conf.copy_paste_url ? formatGoogleUrl(conf.copy_paste_url, 'xlsx') : '';

    console.log('[cf:sync] Downloading spreadsheets and policy...');
    const [policyText, templatesBuf, carsBuf, managerBuf, supervisorBuf, copyPasteBuf] = await Promise.all([
        fetchText(doc1Url),
        fetchBuffer(templatesUrl),
        fetchBuffer(carsUrl),
        fetchBuffer(managerUrl),
        fetchBuffer(supervisorUrl),
        copyPasteUrl ? fetchBuffer(copyPasteUrl) : Promise.resolve(null),
    ]);

    const wbManager = xlsx.read(managerBuf, { type: 'buffer' });
    const managerData = {};
    for (const sheetName of wbManager.SheetNames) {
        const rows = xlsx.utils.sheet_to_json(wbManager.Sheets[sheetName], { header: 1, raw: false });
        const services = [];
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            if (Array.isArray(row) && row.length >= 2 && row[0]) {
                services.push({ name: String(row[0]).trim(), price: String(row[1]).trim() });
            }
        }
        if (services.length > 0) managerData[sheetName] = services;
    }

    const wbSupervisor = xlsx.read(supervisorBuf, { type: 'buffer' });
    const supervisorData = {};
    for (const sheetName of wbSupervisor.SheetNames) {
        const rows = xlsx.utils.sheet_to_json(wbSupervisor.Sheets[sheetName], { header: 1, raw: false });
        if (!Array.isArray(rows) || rows.length < 2) continue;
        const header = (rows[0] || []).map((c) => String(c ?? '').trim().toUpperCase());
        const qIdx = header.indexOf('QUESTION') >= 0 ? header.indexOf('QUESTION') : 0;
        const aIdx = header.indexOf('ANSWER') >= 0 ? header.indexOf('ANSWER') : 1;
        const cIdx = header.indexOf('CATEGORY') >= 0 ? header.indexOf('CATEGORY') : 2;
        const questions = [];
        for (let i = 1; i < rows.length; i++) {
            const row = rows[i];
            if (!Array.isArray(row)) continue;
            const q = String(row[qIdx] ?? '').trim();
            const a = String(row[aIdx] ?? '').trim();
            const c = String(row[cIdx] ?? '').trim();
            if (q && a) questions.push({ question: q, answer: a, category: c });
        }
        supervisorData[sheetName] = questions;
    }

    const wbTemplates = xlsx.read(templatesBuf, { type: 'buffer' });
    const templatesData = {};
    for (const sheetName of wbTemplates.SheetNames) {
        templatesData[sheetName] = xlsx.utils.sheet_to_json(wbTemplates.Sheets[sheetName], { header: 1 });
    }

    const wbCars = xlsx.read(carsBuf, { type: 'buffer' });
    const itemsData = {};
    for (const sheetName of wbCars.SheetNames) {
        itemsData[sheetName] = xlsx.utils.sheet_to_json(wbCars.Sheets[sheetName], { header: 1 });
    }

    const extractFlat = (keys, skipFirst = true, checkEveryColumn = false) => {
        const opts = [];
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
    };

    const extractStateValues = (keys) => {
        const map = {};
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
    };

    const carNameChanges = extractCarNameChanges(itemsData);
    const cars = [
        ...new Set(
            extractFlat(['CARS', 'BOATSPLANESHELICOPTERS', 'MOTORCYCLES'], true, false)
                .map((name) => resolveCarName(name, carNameChanges))
                .concat(Object.values(carNameChanges))
        ),
    ];
    const items = expandBracketedItems(extractFlat(['ITEMS'], true, true));
    const clothing = extractClothing(itemsData);
    const carStateValues = extractStateValues(['CARS', 'BOATSPLANESHELICOPTERS', 'MOTORCYCLES']);

    for (const v of ['a car', 'a motorbike', 'a bike', 'a motorcycle', 'a plane', 'a helicopter', 'a boat', 'an electric car']) {
        if (!cars.includes(v)) cars.push(v);
    }
    if (!items.includes('seeds')) items.push('seeds');

    const parsedItems = {
        cars: cars.sort(),
        carStateValues,
        carNameChanges,
        items: items.sort(),
        clothing: clothing.sort(),
        lastUpdated: new Date().toISOString(),
    };

    const files = {
        'policy.json': { LifeInvader_Internal_Policy: policyText },
        'manager.json': managerData,
        'supervisor.json': supervisorData,
        'templates.json': templatesData,
        'items.json': itemsData,
        'parsed_items.json': parsedItems,
    };

    if (copyPasteBuf) {
        const wbCopyPaste = xlsx.read(copyPasteBuf, { type: 'buffer' });
        const copyPasteData = {};
        const splitList = (val) => val == null ? [] : String(val).trim().split(/\s*\|\|\s*|\r?\n/).map((s) => s.trim()).filter(Boolean);
        const findCol = (hdr, aliases) => hdr.findIndex((h) => aliases.includes(h));
        for (const sheetName of wbCopyPaste.SheetNames) {
            const rows = xlsx.utils.sheet_to_json(wbCopyPaste.Sheets[sheetName], { header: 1, raw: false });
            if (!Array.isArray(rows) || rows.length === 0) continue;
            const header = (rows[0] || []).map((c) => String(c ?? '').trim().toUpperCase());
            let titleIdx = findCol(header, ['TITLE', 'LABEL', 'HEADING', 'SHORTCUT', 'NAME']);
            let textIdx = findCol(header, ['TEXT', 'TEMPLATE', 'MESSAGE', 'CONTENT', 'BODY', 'COPY', 'SNIPPET', 'AD']);
            const catIdx = findCol(header, ['CATEGORY', 'GROUP', 'TAG', 'SECTION']);
            const addIdx = findCol(header, ['ADDITIONS', 'ADDITION', 'EXTRAS', 'EXTRA', 'ADD']);
            const exclIdx = findCol(header, ['EXCLUSIONS', 'EXCLUSION', 'EXCLUDE', 'REMOVE', 'OMIT']);
            const offsetIdx = findCol(header, ['OFFSET', 'HOURS', 'OFFSET_HOURS', 'UK_OFFSET', 'ADD_HOURS']);
            const hasHeader = textIdx >= 0 || titleIdx >= 0 || catIdx >= 0 || addIdx >= 0 || exclIdx >= 0 || offsetIdx >= 0;
            const startRow = hasHeader ? 1 : 0;
            if (!hasHeader) {
                titleIdx = (rows[0] || []).length <= 1 ? -1 : 0;
                textIdx = (rows[0] || []).length <= 1 ? 0 : 1;
            } else if (textIdx < 0) {
                textIdx = titleIdx === 0 ? 1 : 0;
            }
            const items = [];
            for (let i = startRow; i < rows.length; i++) {
                const row = rows[i];
                if (!Array.isArray(row)) continue;
                const text = String(row[textIdx] ?? '').trim();
                if (!text) continue;
                const title = titleIdx >= 0 ? String(row[titleIdx] ?? '').trim() : '';
                const entry = { title: title || `Snippet ${items.length + 1}`, text };
                if (catIdx >= 0 && String(row[catIdx] ?? '').trim()) entry.category = String(row[catIdx]).trim();
                if (addIdx >= 0) { const a = splitList(row[addIdx]); if (a.length) entry.additions = a; }
                if (exclIdx >= 0) { const x = splitList(row[exclIdx]); if (x.length) entry.exclusions = x; }
                if (offsetIdx >= 0 && row[offsetIdx] != null && String(row[offsetIdx]).trim() !== '') {
                    const num = Number(String(row[offsetIdx]).trim());
                    if (Number.isFinite(num)) entry.offsetHours = num;
                }
                items.push(entry);
            }
            if (items.length > 0) copyPasteData[sheetName] = items;
        }
        files['copy_paste.json'] = copyPasteData;
    }

    const payload = { files };

    console.log(`[cf:sync] Pushing ${Object.keys(files).length} datasets to ${appUrl}/api/auth/admin/ingest-data...`);
    const res = await fetch(`${appUrl}/api/auth/admin/ingest-data`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Sync-Secret': syncSecret,
        },
        body: JSON.stringify(payload),
    });

    const bodyText = await res.text();
    if (!res.ok) {
        throw new Error(`Ingest failed (HTTP ${res.status}): ${bodyText}`);
    }
    console.log('[cf:sync] Success:', bodyText);
}

main().catch((err) => {
    console.error('[cf:sync] Error:', err.message);
    process.exit(1);
});
