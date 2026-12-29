export const UK_TIME_ZONE = 'Europe/London';
export const DEFAULT_UK_OFFSET_HOURS = 4;
export const UK_OFFSET_PRESETS = [0, 1, 2, 4, 6, 8, 12, 24] as const;

export type CopyPasteItem = {
    title: string;
    text: string;
    category?: string;
    additions?: string[];
    exclusions?: string[];
    offsetHours?: number;
};

export type CopyPasteData = Record<string, CopyPasteItem[]>;

export type UkTimeFormatOptions = {
    hour12?: boolean;
    includeDate?: boolean;
    includeTz?: boolean;
};

export type UkTimeResult = {
    time: string;
    date: string;
    tzName: string;
    formatted: string;
    rolledOverDay: boolean;
    iso: string;
};

export type RenderCopyPasteVars = {
    name?: string;
    ssn?: string;
    baseDate?: Date;
    offsetHours?: number;
    timeFormat?: UkTimeFormatOptions;
    exclusions?: string[];
    additions?: string[];
    customAddition?: string;
};

export type DetectedPlaceholder = 'Name' | 'SSN' | 'Time' | 'Date';

const HEADER_ALIASES = {
    title: new Set(['TITLE', 'LABEL', 'HEADING', 'SHORTCUT', 'NAME']),
    text: new Set(['TEXT', 'TEMPLATE', 'MESSAGE', 'CONTENT', 'BODY', 'COPY', 'SNIPPET', 'AD']),
    category: new Set(['CATEGORY', 'GROUP', 'TAG', 'SECTION']),
    additions: new Set(['ADDITIONS', 'ADDITION', 'EXTRAS', 'EXTRA', 'ADD']),
    exclusions: new Set(['EXCLUSIONS', 'EXCLUSION', 'EXCLUDE', 'REMOVE', 'OMIT']),
    offsetHours: new Set(['OFFSET', 'HOURS', 'OFFSET_HOURS', 'UK_OFFSET', 'ADD_HOURS']),
};

function findHeaderIndex(headers: string[], aliases: Set<string>): number {
    for (let i = 0; i < headers.length; i++) {
        if (aliases.has(headers[i])) return i;
    }
    return -1;
}

function splitListCell(raw: unknown): string[] {
    if (raw === null || raw === undefined) return [];
    const text = String(raw).trim();
    if (!text) return [];
    return text
        .split(/\s*\|\|\s*|\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
}

/**
 * Normalizes raw dataset JSON into a safe `Record<string, CopyPasteItem[]>`.
 */
export function normalizeCopyPasteData(raw: unknown): CopyPasteData {
    const out: CopyPasteData = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

    for (const [sheetName, list] of Object.entries(raw as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        const items: CopyPasteItem[] = [];
        for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as Record<string, unknown>;
            const text = typeof rec.text === 'string' ? rec.text.trim() : '';
            if (!text) continue;
            const title =
                typeof rec.title === 'string' && rec.title.trim()
                    ? rec.title.trim()
                    : text.split(/\r?\n/)[0].slice(0, 48).trim();
            const item: CopyPasteItem = { title, text };
            if (typeof rec.category === 'string' && rec.category.trim()) {
                item.category = rec.category.trim();
            }
            if (Array.isArray(rec.additions)) {
                const additions = rec.additions
                    .map((v) => String(v ?? '').trim())
                    .filter(Boolean);
                if (additions.length > 0) item.additions = additions;
            }
            if (Array.isArray(rec.exclusions)) {
                const exclusions = rec.exclusions
                    .map((v) => String(v ?? '').trim())
                    .filter(Boolean);
                if (exclusions.length > 0) item.exclusions = exclusions;
            }
            if (typeof rec.offsetHours === 'number' && Number.isFinite(rec.offsetHours)) {
                item.offsetHours = rec.offsetHours;
            }
            items.push(item);
        }
        if (items.length > 0) out[sheetName] = items;
    }

    return out;
}

/**
 * Parses a sheet matrix (header row + data rows) into `CopyPasteItem[]`.
 * Recognizes common header names; otherwise falls back to positional columns
 * (1 col = text, 2 cols = title + text, 3+ cols = title + text + category).
 */
export function parseCopyPasteMatrix(rows: unknown[][], fallbackPrefix = 'Snippet'): CopyPasteItem[] {
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const firstRow = Array.isArray(rows[0]) ? rows[0] : [];
    const header = firstRow.map((c) => String(c ?? '').trim().toUpperCase());

    let titleIdx = findHeaderIndex(header, HEADER_ALIASES.title);
    let textIdx = findHeaderIndex(header, HEADER_ALIASES.text);
    const categoryIdx = findHeaderIndex(header, HEADER_ALIASES.category);
    const additionsIdx = findHeaderIndex(header, HEADER_ALIASES.additions);
    const exclusionsIdx = findHeaderIndex(header, HEADER_ALIASES.exclusions);
    const offsetIdx = findHeaderIndex(header, HEADER_ALIASES.offsetHours);

    const hasRecognizedHeader =
        textIdx >= 0 || titleIdx >= 0 || categoryIdx >= 0 || additionsIdx >= 0 || exclusionsIdx >= 0 || offsetIdx >= 0;

    const startRow = hasRecognizedHeader ? 1 : 0;
    if (!hasRecognizedHeader) {
        const colCount = firstRow.length;
        if (colCount <= 1) {
            titleIdx = -1;
            textIdx = 0;
        } else {
            titleIdx = 0;
            textIdx = 1;
        }
    } else if (textIdx < 0) {
        // Header had e.g. TITLE/CATEGORY without explicit TEXT column — pick second column if present
        textIdx = titleIdx === 0 ? 1 : 0;
    }

    const items: CopyPasteItem[] = [];
    for (let i = startRow; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row)) continue;
        const rawText = row[textIdx];
        const text = rawText === null || rawText === undefined ? '' : String(rawText).trim();
        if (!text) continue;

        const rawTitle = titleIdx >= 0 ? row[titleIdx] : null;
        const title =
            rawTitle !== null && rawTitle !== undefined && String(rawTitle).trim()
                ? String(rawTitle).trim()
                : `${fallbackPrefix} ${items.length + 1}`;

        const item: CopyPasteItem = { title, text };

        if (categoryIdx >= 0) {
            const c = String(row[categoryIdx] ?? '').trim();
            if (c) item.category = c;
        }
        if (additionsIdx >= 0) {
            const additions = splitListCell(row[additionsIdx]);
            if (additions.length > 0) item.additions = additions;
        }
        if (exclusionsIdx >= 0) {
            const exclusions = splitListCell(row[exclusionsIdx]);
            if (exclusions.length > 0) item.exclusions = exclusions;
        }
        if (offsetIdx >= 0 && row[offsetIdx] !== null && row[offsetIdx] !== undefined) {
            const rawOffset = String(row[offsetIdx]).trim();
            if (rawOffset !== '') {
                const parsed = Number(rawOffset);
                if (Number.isFinite(parsed)) item.offsetHours = parsed;
            }
        }

        items.push(item);
    }

    return items;
}

function getUkDateParts(date: Date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: UK_TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZoneName: 'short',
    }).formatToParts(date);

    const read = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
    return {
        day: read('day'),
        month: read('month'),
        year: read('year'),
        hour: read('hour') === '24' ? '00' : read('hour'),
        minute: read('minute'),
        tzName: read('timeZoneName') || 'UK',
    };
}

function formatUkClock(date: Date, hour12: boolean): string {
    const raw = new Intl.DateTimeFormat('en-GB', {
        timeZone: UK_TIME_ZONE,
        hour: hour12 ? 'numeric' : '2-digit',
        minute: '2-digit',
        hour12,
    }).format(date);

    // Ensure consistent "09:05" in 24h and clean uppercase "AM/PM" in 12h
    if (hour12) {
        return raw.replace(/\bam\b/i, 'AM').replace(/\bpm\b/i, 'PM');
    }
    return raw.replace(/^24:/, '00:');
}

/**
 * Formats a `Date` in UK local time (`Europe/London`), automatically honoring GMT/BST.
 */
export function formatUkTime(
    date: Date,
    options: UkTimeFormatOptions = {},
    referenceDate?: Date
): UkTimeResult {
    const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
    const parts = getUkDateParts(safeDate);
    const dateStr = `${parts.day}/${parts.month}/${parts.year}`;
    const timeStr = formatUkClock(safeDate, Boolean(options.hour12));

    let rolledOverDay = false;
    if (referenceDate && !Number.isNaN(referenceDate.getTime())) {
        const refParts = getUkDateParts(referenceDate);
        rolledOverDay = `${refParts.year}-${refParts.month}-${refParts.day}` !== `${parts.year}-${parts.month}-${parts.day}`;
    }

    const segments: string[] = [];
    if (options.includeDate) segments.push(dateStr);
    segments.push(timeStr);
    if (options.includeTz) segments.push(parts.tzName);

    return {
        time: timeStr,
        date: dateStr,
        tzName: parts.tzName,
        formatted: segments.join(' '),
        rolledOverDay,
        iso: safeDate.toISOString(),
    };
}

/**
 * Adds `offsetHours` to `baseDate` and formats the result in UK time (`Europe/London`).
 */
export function calculateUkTime(
    baseDate: Date = new Date(),
    offsetHours: number = DEFAULT_UK_OFFSET_HOURS,
    options: UkTimeFormatOptions = {}
): UkTimeResult {
    const safeBase = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;
    const safeOffset = Number.isFinite(offsetHours) ? offsetHours : DEFAULT_UK_OFFSET_HOURS;
    const target = new Date(safeBase.getTime() + safeOffset * 3600_000);
    return formatUkTime(target, options, safeBase);
}

/**
 * Detects which dynamic placeholders appear in a template string so the UI
 * can badge them cleanly.
 */
export function detectPlaceholders(template: string): DetectedPlaceholder[] {
    const found: DetectedPlaceholder[] = [];
    const text = template || '';
    if (/(?:\{\{?\s*name\s*\}?\}|\[\s*name\s*\]|<\s*name\s*>)/i.test(text)) found.push('Name');
    if (/(?:\{\{?\s*ssn\s*\}?\}|\[\s*ssn\s*\]|<\s*ssn\s*>)/i.test(text)) found.push('SSN');
    if (
        /(?:\{\{?\s*(?:uk[_\s]?)?(?:time|now)(?:\s*[+-]\s*\d+(?:\.\d+)?)?\s*\}?\}|\[\s*(?:uk[_\s]?)?(?:time|now)(?:\s*[+-]\s*\d+(?:\.\d+)?)?\s*\]|<\s*(?:uk[_\s]?)?(?:time|now)(?:\s*[+-]\s*\d+(?:\.\d+)?)?\s*>)/i.test(
            text
        )
    ) {
        found.push('Time');
    }
    if (/(?:\{\{?\s*(?:uk[_\s]?)?date\s*\}?\}|\[\s*(?:uk[_\s]?)?date\s*\]|<\s*(?:uk[_\s]?)?date\s*>)/i.test(text)) {
        found.push('Date');
    }
    return found;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyExclusion(source: string, exclusion: string): string {
    const target = exclusion.trim();
    if (!target) return source;
    const re = new RegExp(escapeRegExp(target), 'gi');
    return source.replace(re, '');
}

function tidyText(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((line) => line.replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').trimEnd())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Renders a premade snippet by replacing Name, SSN, and UK time tokens,
 * removing excluded phrases, and appending selected/custom additions.
 */
export function renderCopyPasteTemplate(template: string, vars: RenderCopyPasteVars = {}): string {
    const baseDate = vars.baseDate ?? new Date();
    const defaultOffset = Number.isFinite(vars.offsetHours) ? (vars.offsetHours as number) : DEFAULT_UK_OFFSET_HOURS;
    const timeFormat = vars.timeFormat ?? {};

    const nameVal = (vars.name ?? '').trim();
    const ssnVal = (vars.ssn ?? '').trim();
    const defaultTime = calculateUkTime(baseDate, defaultOffset, timeFormat);
    const nowTime = formatUkTime(baseDate, timeFormat, baseDate);

    let result = String(template ?? '');

    // 1. Replace Name & SSN placeholders ({Name}, {{Name}}, [Name], <Name>)
    if (nameVal) {
        result = result.replace(/(?:\{\{?\s*name\s*\}?\}|\[\s*name\s*\]|<\s*name\s*>)/gi, nameVal);
    }
    if (ssnVal) {
        result = result.replace(/(?:\{\{?\s*ssn\s*\}?\}|\[\s*ssn\s*\]|<\s*ssn\s*>)/gi, ssnVal);
    }

    // 2. Replace inline offset UK time tokens like {Time+4}, {UK_TIME+2}, [Time-1]
    result = result.replace(
        /(?:\{\{?\s*(?:uk[_\s]?)?time\s*([+-]\s*\d+(?:\.\d+)?)\s*\}?\}|\[\s*(?:uk[_\s]?)?time\s*([+-]\s*\d+(?:\.\d+)?)\s*\]|<\s*(?:uk[_\s]?)?time\s*([+-]\s*\d+(?:\.\d+)?)\s*>)/gi,
        (_m, g1: string | undefined, g2: string | undefined, g3: string | undefined) => {
            const rawOffset = (g1 ?? g2 ?? g3 ?? '').replace(/\s+/g, '');
            const hrs = Number(rawOffset);
            return calculateUkTime(baseDate, Number.isFinite(hrs) ? hrs : defaultOffset, timeFormat).formatted;
        }
    );

    // 3. Replace default UK time & current UK time/date tokens
    result = result.replace(/(?:\{\{?\s*(?:uk[_\s]?)?time\s*\}?\}|\[\s*(?:uk[_\s]?)?time\s*\]|<\s*(?:uk[_\s]?)?time\s*>)/gi, defaultTime.formatted);
    result = result.replace(/(?:\{\{?\s*(?:uk[_\s]?)?now\s*\}?\}|\[\s*(?:uk[_\s]?)?now\s*\]|<\s*(?:uk[_\s]?)?now\s*>)/gi, nowTime.formatted);
    result = result.replace(/(?:\{\{?\s*(?:uk[_\s]?)?date\s*\}?\}|\[\s*(?:uk[_\s]?)?date\s*\]|<\s*(?:uk[_\s]?)?date\s*>)/gi, defaultTime.date);

    // 4. Remove excluded phrases (if any)
    if (Array.isArray(vars.exclusions)) {
        for (const excl of vars.exclusions) {
            result = applyExclusion(result, excl);
        }
    }

    // 5. Tidy spacing after replacements & exclusions
    result = tidyText(result);

    // 6. Append selected additions & custom addition text
    const additionsToAppend: string[] = [];
    if (Array.isArray(vars.additions)) {
        for (const add of vars.additions) {
            const trimmed = add.trim();
            if (trimmed) additionsToAppend.push(trimmed);
        }
    }
    const customAdd = (vars.customAddition ?? '').trim();
    if (customAdd) additionsToAppend.push(customAdd);

    if (additionsToAppend.length > 0) {
        const renderedAdditions = additionsToAppend.map((add) => {
            let text = add;
            if (nameVal) text = text.replace(/(?:\{\{?\s*name\s*\}?\}|\[\s*name\s*\]|<\s*name\s*>)/gi, nameVal);
            if (ssnVal) text = text.replace(/(?:\{\{?\s*ssn\s*\}?\}|\[\s*ssn\s*\]|<\s*ssn\s*>)/gi, ssnVal);
            text = text.replace(/(?:\{\{?\s*(?:uk[_\s]?)?time\s*\}?\}|\[\s*(?:uk[_\s]?)?time\s*\]|<\s*(?:uk[_\s]?)?time\s*>)/gi, defaultTime.formatted);
            text = text.replace(/(?:\{\{?\s*(?:uk[_\s]?)?now\s*\}?\}|\[\s*(?:uk[_\s]?)?now\s*\]|<\s*(?:uk[_\s]?)?now\s*>)/gi, nowTime.formatted);
            text = text.replace(/(?:\{\{?\s*(?:uk[_\s]?)?date\s*\}?\}|\[\s*(?:uk[_\s]?)?date\s*\]|<\s*(?:uk[_\s]?)?date\s*>)/gi, defaultTime.date);
            return text;
        });
        result = [result, ...renderedAdditions].filter(Boolean).join('\n');
    }

    return result;
}
