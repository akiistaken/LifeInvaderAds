"use client";

import { useState, useMemo, useEffect, memo, useCallback } from 'react';
import {
    DEFAULT_UK_OFFSET_HOURS,
    UK_OFFSET_PRESETS,
    type CopyPasteData,
    type CopyPasteItem,
    normalizeCopyPasteData,
    calculateUkTime,
    formatUkTime,
    detectPlaceholders,
    renderCopyPasteTemplate,
} from '@/lib/copy-paste';
import { useBrowserPolling } from '@/lib/use-browser-polling';

const STORAGE_KEYS = {
    name: 'copypaste_name',
    ssn: 'copypaste_ssn',
    offsetHours: 'copypaste_offset_hours',
    hour12: 'copypaste_hour12',
    includeDate: 'copypaste_include_date',
    includeTz: 'copypaste_include_tz',
    globalExclusion: 'copypaste_global_exclusion',
    globalAddition: 'copypaste_global_addition',
} as const;

function readLocal(key: string, fallback = ''): string {
    if (typeof window === 'undefined') return fallback;
    try {
        return localStorage.getItem(key) ?? fallback;
    } catch {
        return fallback;
    }
}

function writeLocal(key: string, value: string) {
    if (typeof window === 'undefined') return;
    try {
        localStorage.setItem(key, value);
    } catch {}
}

function CopyPasteTab({ data }: { data: CopyPasteData }) {
    const normalizedData = useMemo(() => normalizeCopyPasteData(data), [data]);
    const sheetNames = useMemo(() => Object.keys(normalizedData), [normalizedData]);

    const [activeSheet, setActiveSheet] = useState<string>('');
    const [searchQuery, setSearchQuery] = useState('');

    // Core clipboard variables
    const [name, setName] = useState(() => readLocal(STORAGE_KEYS.name));
    const [ssn, setSsn] = useState(() => readLocal(STORAGE_KEYS.ssn));
    const [offsetHours, setOffsetHours] = useState<number>(() => {
        const parsed = Number(readLocal(STORAGE_KEYS.offsetHours, String(DEFAULT_UK_OFFSET_HOURS)));
        return Number.isFinite(parsed) ? parsed : DEFAULT_UK_OFFSET_HOURS;
    });
    const [hour12, setHour12] = useState(() => readLocal(STORAGE_KEYS.hour12) === 'true');
    const [includeDate, setIncludeDate] = useState(() => readLocal(STORAGE_KEYS.includeDate) === 'true');
    const [includeTz, setIncludeTz] = useState(() => readLocal(STORAGE_KEYS.includeTz, 'true') !== 'false');

    // Global exclusions & additions (one phrase per line for exclusions)
    const [globalExclusionText, setGlobalExclusionText] = useState(() => readLocal(STORAGE_KEYS.globalExclusion));
    const [globalAdditionText, setGlobalAdditionText] = useState(() => readLocal(STORAGE_KEYS.globalAddition));

    // Per-card toggled exclusions/additions keyed by `${sheet}::${index}`
    const [activeExclusions, setActiveExclusions] = useState<Record<string, Record<number, boolean>>>({});
    const [activeAdditions, setActiveAdditions] = useState<Record<string, Record<number, boolean>>>({});
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [copiedTime, setCopiedTime] = useState(false);

    // Live reference clock (pauses automatically when tab is hidden or window unfocused)
    const [now, setNow] = useState<Date>(() => new Date());
    const tickClock = useCallback(async () => {
        setNow(new Date());
    }, []);
    useBrowserPolling(tickClock, true, 15000, 0);

    // Persist inputs locally
    useEffect(() => { writeLocal(STORAGE_KEYS.name, name); }, [name]);
    useEffect(() => { writeLocal(STORAGE_KEYS.ssn, ssn); }, [ssn]);
    useEffect(() => { writeLocal(STORAGE_KEYS.offsetHours, String(offsetHours)); }, [offsetHours]);
    useEffect(() => { writeLocal(STORAGE_KEYS.hour12, String(hour12)); }, [hour12]);
    useEffect(() => { writeLocal(STORAGE_KEYS.includeDate, String(includeDate)); }, [includeDate]);
    useEffect(() => { writeLocal(STORAGE_KEYS.includeTz, String(includeTz)); }, [includeTz]);
    useEffect(() => { writeLocal(STORAGE_KEYS.globalExclusion, globalExclusionText); }, [globalExclusionText]);
    useEffect(() => { writeLocal(STORAGE_KEYS.globalAddition, globalAdditionText); }, [globalAdditionText]);

    // Auto-select first sheet when synced data arrives
    const effectiveSheet = sheetNames.includes(activeSheet) ? activeSheet : (sheetNames[0] || '');

    const timeFormat = useMemo(
        () => ({ hour12, includeDate, includeTz }),
        [hour12, includeDate, includeTz]
    );

    const ukNow = useMemo(() => formatUkTime(now, timeFormat, now), [now, timeFormat]);
    const ukTarget = useMemo(() => calculateUkTime(now, offsetHours, timeFormat), [now, offsetHours, timeFormat]);

    const globalExclusions = useMemo(
        () =>
            globalExclusionText
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
        [globalExclusionText]
    );

    const currentItems: { item: CopyPasteItem; index: number; key: string }[] = useMemo(() => {
        const list = effectiveSheet ? (normalizedData[effectiveSheet] || []) : [];
        const q = searchQuery.trim().toLowerCase();
        return list
            .map((item, index) => ({ item, index, key: `${effectiveSheet}::${index}` }))
            .filter(({ item }) => {
                if (!q) return true;
                return (
                    item.title.toLowerCase().includes(q) ||
                    item.text.toLowerCase().includes(q) ||
                    (item.category || '').toLowerCase().includes(q)
                );
            });
    }, [effectiveSheet, normalizedData, searchQuery]);

    const totalItems = useMemo(
        () => sheetNames.reduce((sum, s) => sum + (normalizedData[s]?.length || 0), 0),
        [sheetNames, normalizedData]
    );

    const buildItemText = (item: CopyPasteItem, cardKey: string, baseDate: Date) => {
        const cardExclMap = activeExclusions[cardKey] || {};
        const cardAddMap = activeAdditions[cardKey] || {};

        const selectedSheetExclusions = (item.exclusions || []).filter((_, i) => Boolean(cardExclMap[i]));
        const selectedSheetAdditions = (item.additions || []).filter((_, i) => Boolean(cardAddMap[i]));

        return renderCopyPasteTemplate(item.text, {
            name,
            ssn,
            baseDate,
            offsetHours: item.offsetHours ?? offsetHours,
            timeFormat,
            exclusions: [...selectedSheetExclusions, ...globalExclusions],
            additions: selectedSheetAdditions,
            customAddition: globalAdditionText,
        });
    };

    const handleCopyItem = async (item: CopyPasteItem, cardKey: string) => {
        // Always calculate UK time at the exact moment the user clicks Copy
        const freshNow = new Date();
        setNow(freshNow);
        const finalText = buildItemText(item, cardKey, freshNow);
        await navigator.clipboard.writeText(finalText);
        setCopiedKey(cardKey);
        setTimeout(() => setCopiedKey((prev) => (prev === cardKey ? null : prev)), 1600);
    };

    const handleCopyUkTime = async () => {
        const freshNow = new Date();
        setNow(freshNow);
        const result = calculateUkTime(freshNow, offsetHours, timeFormat);
        await navigator.clipboard.writeText(result.formatted);
        setCopiedTime(true);
        setTimeout(() => setCopiedTime(false), 1500);
    };

    const handleClearFields = () => {
        setName('');
        setSsn('');
        setGlobalExclusionText('');
        setGlobalAdditionText('');
        setActiveExclusions({});
        setActiveAdditions({});
    };

    const toggleCardExclusion = (cardKey: string, idx: number) => {
        setActiveExclusions((prev) => ({
            ...prev,
            [cardKey]: {
                ...(prev[cardKey] || {}),
                [idx]: !(prev[cardKey]?.[idx]),
            },
        }));
    };

    const toggleCardAddition = (cardKey: string, idx: number) => {
        setActiveAdditions((prev) => ({
            ...prev,
            [cardKey]: {
                ...(prev[cardKey] || {}),
                [idx]: !(prev[cardKey]?.[idx]),
            },
        }));
    };

    const offsetLabel = offsetHours === 0 ? 'Now' : `${offsetHours > 0 ? '+' : ''}${offsetHours}h`;

    return (
        <div className="flex flex-col gap-6 animate-in fade-in duration-300">
            {/* Header + Inputs */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-5">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-brand-100 rounded-xl flex items-center justify-center text-brand-600 text-xl shadow-inner shrink-0">
                            📋
                        </div>
                        <div>
                            <h2 className="text-sm font-black text-neutral-800 uppercase tracking-tight">
                                Copy / Paste Clipboard
                            </h2>
                            <p className="text-[10px] font-mono text-neutral-500">
                                Sheet-backed premade texts with Name, SSN, exclusions/additions &amp; live UK time calculator
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <span className="text-[10px] font-mono font-bold uppercase tracking-wider px-2.5 py-1 rounded-lg bg-neutral-100 border border-neutral-300 text-neutral-600">
                            {totalItems} {totalItems === 1 ? 'Template' : 'Templates'}
                        </span>
                        <button
                            type="button"
                            onClick={handleClearFields}
                            className="px-3 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider border border-neutral-300 bg-neutral-50 text-neutral-700 hover:bg-neutral-200 transition-colors"
                        >
                            Clear Fields
                        </button>
                    </div>
                </div>

                {/* Name + SSN + Exclusions/Additions Grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label htmlFor="copypaste-name-input" className="text-[10px] font-bold text-neutral-600 uppercase tracking-wider mb-1 block">
                            Name
                        </label>
                        <input
                            id="copypaste-name-input"
                            type="text"
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            placeholder="Enter Name (fills {Name})"
                            className="w-full bg-neutral-50 border border-neutral-300 rounded-xl px-3.5 py-2.5 text-sm font-mono text-neutral-800 outline-none focus:border-brand-500 transition-all placeholder:text-neutral-400"
                        />
                    </div>
                    <div>
                        <label htmlFor="copypaste-ssn-input" className="text-[10px] font-bold text-neutral-600 uppercase tracking-wider mb-1 block">
                            SSN
                        </label>
                        <input
                            id="copypaste-ssn-input"
                            type="text"
                            value={ssn}
                            onChange={(e) => setSsn(e.target.value)}
                            placeholder="Enter SSN (fills {SSN})"
                            className="w-full bg-neutral-50 border border-neutral-300 rounded-xl px-3.5 py-2.5 text-sm font-mono text-neutral-800 outline-none focus:border-brand-500 transition-all placeholder:text-neutral-400"
                        />
                    </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label htmlFor="copypaste-exclusions-input" className="text-[10px] font-bold text-neutral-600 uppercase tracking-wider mb-1 block">
                            Global Exclusions <span className="font-mono font-normal text-neutral-500">(one phrase per line to remove)</span>
                        </label>
                        <textarea
                            id="copypaste-exclusions-input"
                            value={globalExclusionText}
                            onChange={(e) => setGlobalExclusionText(e.target.value)}
                            rows={2}
                            placeholder="Text/phrases to strip from copied output..."
                            className="w-full bg-neutral-50 border border-neutral-300 rounded-xl px-3.5 py-2 text-xs font-mono text-neutral-800 outline-none focus:border-brand-500 transition-all resize-y placeholder:text-neutral-400"
                        />
                    </div>
                    <div>
                        <label htmlFor="copypaste-additions-input" className="text-[10px] font-bold text-neutral-600 uppercase tracking-wider mb-1 block">
                            Global Addition <span className="font-mono font-normal text-neutral-500">(appended on copy)</span>
                        </label>
                        <textarea
                            id="copypaste-additions-input"
                            value={globalAdditionText}
                            onChange={(e) => setGlobalAdditionText(e.target.value)}
                            rows={2}
                            placeholder="Extra text to append (supports {Name}, {SSN}, {Time})..."
                            className="w-full bg-neutral-50 border border-neutral-300 rounded-xl px-3.5 py-2 text-xs font-mono text-neutral-800 outline-none focus:border-brand-500 transition-all resize-y placeholder:text-neutral-400"
                        />
                    </div>
                </div>
            </div>

            {/* UK Time Calculator */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div>
                        <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                            UK Time Calculator (Europe/London)
                        </h3>
                        <p className="text-[10px] font-mono text-neutral-500 mt-0.5">
                            Automatically handles GMT/BST &amp; recalculates fresh at the exact moment you click Copy
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={handleCopyUkTime}
                        className="px-3.5 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider bg-brand-500 text-white hover:bg-brand-600 transition-colors shadow-sm"
                    >
                        {copiedTime ? 'Copied ✓' : `Copy ${offsetLabel} Time`}
                    </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="p-3.5 rounded-xl bg-neutral-50 border border-neutral-300 flex flex-col gap-0.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">
                            Current UK Time
                        </span>
                        <span className="text-lg font-black font-mono text-neutral-800">
                            {ukNow.time}{' '}
                            <span className="text-xs font-bold text-neutral-500">{ukNow.tzName}</span>
                        </span>
                        <span className="text-[10px] font-mono text-neutral-500">{ukNow.date}</span>
                    </div>

                    <div className="p-3.5 rounded-xl bg-brand-500/5 border border-brand-500/30 flex flex-col gap-0.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-brand-600">
                            Calculated ({offsetLabel})
                        </span>
                        <span className="text-lg font-black font-mono text-brand-600">
                            {ukTarget.formatted}
                        </span>
                        <span className="text-[10px] font-mono text-neutral-600">
                            {ukTarget.date}
                            {ukTarget.rolledOverDay ? ' · Next/prev day' : ''}
                        </span>
                    </div>

                    <div className="p-3.5 rounded-xl bg-neutral-50 border border-neutral-300 flex flex-col justify-between gap-2">
                        <label htmlFor="copypaste-offset-input" className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">
                            Offset (Hours from Copy Time)
                        </label>
                        <div className="flex items-center gap-2">
                            <input
                                id="copypaste-offset-input"
                                type="number"
                                step="0.5"
                                value={offsetHours}
                                onChange={(e) => {
                                    const v = Number(e.target.value);
                                    if (Number.isFinite(v)) setOffsetHours(v);
                                }}
                                className="w-24 bg-white border border-neutral-300 rounded-lg px-2.5 py-1.5 text-sm font-mono font-bold text-neutral-800 outline-none focus:border-brand-500"
                            />
                            <span className="text-[10px] font-mono text-neutral-500">hrs ({`{Time}`})</span>
                        </div>
                    </div>
                </div>

                <div className="flex items-center justify-between gap-3 flex-wrap pt-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                        {UK_OFFSET_PRESETS.map((hrs) => {
                            const active = offsetHours === hrs;
                            return (
                                <button
                                    key={hrs}
                                    type="button"
                                    onClick={() => setOffsetHours(hrs)}
                                    className={`px-2.5 py-1 rounded-lg text-[10px] font-bold font-mono border transition-colors ${
                                        active
                                            ? 'bg-brand-500 text-white border-brand-600'
                                            : 'bg-neutral-50 text-neutral-600 border-neutral-300 hover:border-brand-300 hover:text-brand-500'
                                    }`}
                                >
                                    {hrs === 0 ? 'Now' : `+${hrs}h`}
                                </button>
                            );
                        })}
                    </div>

                    <div className="flex items-center gap-3 flex-wrap text-[11px] font-bold text-neutral-700">
                        <label className="flex items-center gap-1.5 cursor-pointer select-none">
                            <input type="checkbox" checked={hour12} onChange={(e) => setHour12(e.target.checked)} className="w-3.5 h-3.5" />
                            <span>12-hour</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer select-none">
                            <input type="checkbox" checked={includeDate} onChange={(e) => setIncludeDate(e.target.checked)} className="w-3.5 h-3.5" />
                            <span>Include Date</span>
                        </label>
                        <label className="flex items-center gap-1.5 cursor-pointer select-none">
                            <input type="checkbox" checked={includeTz} onChange={(e) => setIncludeTz(e.target.checked)} className="w-3.5 h-3.5" />
                            <span>Include GMT/BST</span>
                        </label>
                    </div>
                </div>
            </div>

            {/* Premade Texts / Sheet Clipboard */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                        Premade Texts
                    </h3>
                    {totalItems > 0 && (
                        <input
                            type="text"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder="Search snippets..."
                            className="w-full sm:w-64 bg-neutral-50 border border-neutral-300 rounded-xl px-3.5 py-1.5 text-xs font-mono text-neutral-800 outline-none focus:border-brand-500 placeholder:text-neutral-400"
                        />
                    )}
                </div>

                {sheetNames.length > 1 && (
                    <div className="flex overflow-x-auto gap-2 pb-1 custom-scrollbar">
                        {sheetNames.map((sheet) => {
                            const active = effectiveSheet === sheet;
                            return (
                                <button
                                    key={sheet}
                                    type="button"
                                    onClick={() => setActiveSheet(sheet)}
                                    className={`px-3.5 py-1.5 rounded-xl text-[10px] font-bold uppercase tracking-wider whitespace-nowrap transition-all border shadow-sm flex items-center gap-1.5 ${
                                        active
                                            ? 'bg-brand-500 text-white border-brand-600'
                                            : 'bg-neutral-50 text-neutral-600 border-neutral-300 hover:border-brand-300 hover:text-brand-500'
                                    }`}
                                >
                                    <span>{sheet}</span>
                                    <span
                                        className={`text-[9px] font-mono px-1.5 py-0.5 rounded ${
                                            active ? 'bg-white/20 text-white' : 'bg-neutral-200/80 text-neutral-600'
                                        }`}
                                    >
                                        {normalizedData[sheet].length}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                )}

                {totalItems === 0 ? (
                    <div className="p-8 rounded-xl border border-dashed border-neutral-300 bg-neutral-50 text-center flex flex-col gap-2">
                        <p className="text-sm font-bold text-neutral-700">
                            No Copy/Paste texts synced yet.
                        </p>
                        <p className="text-[11px] font-mono text-neutral-500 max-w-xl mx-auto leading-relaxed">
                            Add your Google Sheet URL in <span className="font-bold">Settings → Config → Copy/Paste Sheet URL</span>, save, and click <span className="font-bold">Sync DB</span>. Supported columns: <span className="font-bold">Title</span>, <span className="font-bold">Text</span>, <span className="font-bold">Category</span>, <span className="font-bold">Additions</span>, <span className="font-bold">Exclusions</span>, <span className="font-bold">Offset</span>.
                        </p>
                        <p className="text-[10px] font-mono text-neutral-500">
                            Placeholders: {'{Name}'}, {'{SSN}'}, {'{Time}'}, {'{Time+4}'}, {'{Now}'}, {'{Date}'}
                        </p>
                    </div>
                ) : currentItems.length === 0 ? (
                    <div className="p-6 rounded-xl border border-dashed border-neutral-300 bg-neutral-50 text-center text-xs font-mono text-neutral-500">
                        No snippets match &ldquo;{searchQuery}&rdquo;.
                    </div>
                ) : (
                    <div className="grid grid-cols-1 gap-3">
                        {currentItems.map(({ item, key }) => {
                            const placeholders = detectPlaceholders(item.text);
                            const preview = buildItemText(item, key, now);
                            const isCopied = copiedKey === key;
                            const cardExclMap = activeExclusions[key] || {};
                            const cardAddMap = activeAdditions[key] || {};

                            return (
                                <div
                                    key={key}
                                    className="p-4 rounded-xl border border-neutral-300 bg-neutral-50/80 flex flex-col gap-3"
                                >
                                    <div className="flex items-start justify-between gap-3 flex-wrap">
                                        <div className="flex items-center gap-2 flex-wrap min-w-0">
                                            <span className="text-sm font-black text-neutral-800 break-words">
                                                {item.title}
                                            </span>
                                            {item.category && (
                                                <span className="text-[9px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-white border border-neutral-300 text-neutral-600">
                                                    {item.category}
                                                </span>
                                            )}
                                            {placeholders.map((ph) => (
                                                <span
                                                    key={ph}
                                                    className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-brand-500/10 text-brand-600 border border-brand-500/20"
                                                >
                                                    {`{${ph}}`}
                                                </span>
                                            ))}
                                            {typeof item.offsetHours === 'number' && (
                                                <span className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-neutral-200/80 text-neutral-600">
                                                    {item.offsetHours >= 0 ? `+${item.offsetHours}h` : `${item.offsetHours}h`}
                                                </span>
                                            )}
                                        </div>

                                        <button
                                            type="button"
                                            onClick={() => handleCopyItem(item, key)}
                                            className="px-4 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider bg-brand-500 text-white hover:bg-brand-600 transition-colors shadow-sm shrink-0"
                                        >
                                            {isCopied ? 'Copied ✓' : 'Copy'}
                                        </button>
                                    </div>

                                    {(item.exclusions?.length || item.additions?.length) ? (
                                        <div className="flex flex-col gap-2 text-[11px]">
                                            {item.exclusions && item.exclusions.length > 0 && (
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">
                                                        Exclude:
                                                    </span>
                                                    {item.exclusions.map((excl, idx) => (
                                                        <label
                                                            key={idx}
                                                            className="flex items-center gap-1 px-2 py-0.5 rounded-md border border-neutral-300 bg-white cursor-pointer select-none font-mono text-[10px] text-neutral-700"
                                                        >
                                                            <input
                                                                type="checkbox"
                                                                checked={Boolean(cardExclMap[idx])}
                                                                onChange={() => toggleCardExclusion(key, idx)}
                                                                className="w-3 h-3"
                                                            />
                                                            <span className={cardExclMap[idx] ? 'line-through text-neutral-400' : ''}>
                                                                {excl}
                                                            </span>
                                                        </label>
                                                    ))}
                                                </div>
                                            )}
                                            {item.additions && item.additions.length > 0 && (
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500">
                                                        Add:
                                                    </span>
                                                    {item.additions.map((add, idx) => (
                                                        <label
                                                            key={idx}
                                                            className="flex items-center gap-1 px-2 py-0.5 rounded-md border border-neutral-300 bg-white cursor-pointer select-none font-mono text-[10px] text-neutral-700"
                                                        >
                                                            <input
                                                                type="checkbox"
                                                                checked={Boolean(cardAddMap[idx])}
                                                                onChange={() => toggleCardAddition(key, idx)}
                                                                className="w-3 h-3"
                                                            />
                                                            <span>{add}</span>
                                                        </label>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    ) : null}

                                    <pre className="p-3 rounded-lg bg-white border border-neutral-300 text-xs font-mono text-neutral-800 whitespace-pre-wrap break-words leading-relaxed select-all">
                                        {preview}
                                    </pre>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}

const MemoCopyPasteTab = memo(CopyPasteTab);
export default MemoCopyPasteTab;
