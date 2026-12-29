"use client";

import { useState, useMemo, useEffect, memo } from 'react';
import {
    SUPERVISOR_DIFFICULTIES,
    type SupervisorDifficulty,
    type SupervisorData,
    type SupervisorQuestion,
    type SupervisorQuestionRef,
    type SupervisorOverride,
    type AnswerCheckItem,
    type ParsedSubmissionsResult,
    pickRandomQuestions,
    parseSubmittedEntries,
    evaluateAgainstDatabase,
    isItemEffectiveCorrect,
    formatQuestionsForCopy,
    formatCopyPreview,
    computeWordDiff,
} from '@/lib/supervisor';

const QUESTIONS_PER_SET = 7;

function InlineDiffView({ submitted, expected }: { submitted: string; expected: string }) {
    const segments = useMemo(() => computeWordDiff(submitted, expected), [submitted, expected]);
    return (
        <span className="whitespace-pre-wrap break-words">
            {segments.map((seg, i) => {
                if (seg.type === 'equal') return <span key={i}>{seg.text}</span>;
                if (seg.type === 'delete') {
                    return (
                        <span
                            key={i}
                            className="bg-red-500/25 text-red-700 line-through decoration-red-500 rounded px-0.5 font-semibold"
                            title="Extra or wrong in submitted answer"
                        >
                            {seg.text}
                        </span>
                    );
                }
                return (
                    <span
                        key={i}
                        className="bg-green-500/25 text-green-700 underline decoration-green-600 rounded px-0.5 font-semibold"
                        title="Missing or expected from DB answer"
                    >
                        {seg.text}
                    </span>
                );
            })}
        </span>
    );
}

function SupervisorTab({ data }: { data: SupervisorData }) {
    const normalizedData = useMemo(() => {
        const result: Record<SupervisorDifficulty, SupervisorQuestion[]> = {
            Easy: [],
            Medium: [],
            Hard: [],
            'Very Hard': [],
        };
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            for (const diff of SUPERVISOR_DIFFICULTIES) {
                const raw = data[diff];
                if (Array.isArray(raw)) {
                    result[diff] = raw.filter(
                        (q): q is SupervisorQuestion =>
                            Boolean(q && typeof q === 'object' && typeof q.question === 'string' && typeof q.answer === 'string')
                    );
                }
            }
        }
        return result;
    }, [data]);

    const [activeDifficulty, setActiveDifficulty] = useState<SupervisorDifficulty>('Easy');
    const [activeQuestions, setActiveQuestions] = useState<SupervisorQuestion[]>([]);
    const [rolledForKey, setRolledForKey] = useState<string>('');
    const [showAnswers, setShowAnswers] = useState(false);
    const [questionsCopied, setQuestionsCopied] = useState(false);

    const [rawAnswers, setRawAnswers] = useState('');
    const [parsedMeta, setParsedMeta] = useState<ParsedSubmissionsResult | null>(null);
    const [checkResults, setCheckResults] = useState<AnswerCheckItem[] | null>(null);
    const [overrides, setOverrides] = useState<Record<number, SupervisorOverride>>({});
    const [previewCopied, setPreviewCopied] = useState(false);

    const currentPool = normalizedData[activeDifficulty];
    const poolKey = `${activeDifficulty}:${currentPool.length}`;
    const uniqueCategoryCount = useMemo(
        () => new Set(currentPool.map((q) => (q.category ?? '').trim().toLowerCase()).filter(Boolean)).size,
        [currentPool]
    );

    const fullDbPool = useMemo<SupervisorQuestionRef[]>(() => {
        const activeSet = new Set(activeQuestions.map((q) => `${q.question}\0${q.answer}`));
        const refs: SupervisorQuestionRef[] = [];
        for (const diff of SUPERVISOR_DIFFICULTIES) {
            for (const q of normalizedData[diff]) {
                refs.push({
                    ...q,
                    difficulty: diff,
                    isActive: diff === activeDifficulty && activeSet.has(`${q.question}\0${q.answer}`),
                });
            }
        }
        return refs;
    }, [normalizedData, activeDifficulty, activeQuestions]);

    // Roll automatically on first mount or when data finishes loading asynchronously
    useEffect(() => {
        if (currentPool.length > 0 && rolledForKey !== poolKey && activeQuestions.length === 0) {
            const timer = setTimeout(() => {
                setActiveQuestions(pickRandomQuestions(currentPool, QUESTIONS_PER_SET));
                setRolledForKey(poolKey);
            }, 0);
            return () => clearTimeout(timer);
        }
    }, [currentPool, poolKey, rolledForKey, activeQuestions.length]);

    const resetChecker = () => {
        setRawAnswers('');
        setParsedMeta(null);
        setCheckResults(null);
        setOverrides({});
        setPreviewCopied(false);
    };

    const handleSelectDifficulty = (diff: SupervisorDifficulty) => {
        const pool = normalizedData[diff];
        setActiveDifficulty(diff);
        setActiveQuestions(pickRandomQuestions(pool, QUESTIONS_PER_SET));
        setRolledForKey(`${diff}:${pool.length}`);
        setQuestionsCopied(false);
        resetChecker();
    };

    const handleReroll = () => {
        setActiveQuestions(pickRandomQuestions(currentPool, QUESTIONS_PER_SET));
        setRolledForKey(poolKey);
        setQuestionsCopied(false);
        resetChecker();
    };

    const handleCopyQuestions = async () => {
        if (activeQuestions.length === 0) return;
        const text = formatQuestionsForCopy(activeQuestions);
        await navigator.clipboard.writeText(text);
        setQuestionsCopied(true);
        setTimeout(() => setQuestionsCopied(false), 1500);
    };

    const handleCheckAnswers = () => {
        if (fullDbPool.length === 0 || !rawAnswers.trim()) return;
        const parsed = parseSubmittedEntries(rawAnswers);
        setParsedMeta(parsed);
        setCheckResults(evaluateAgainstDatabase(fullDbPool, parsed.entries));
        setOverrides({});
        setPreviewCopied(false);
    };

    const handleToggleOverride = (item: AnswerCheckItem) => {
        setOverrides((prev) => {
            const current = prev[item.index] ?? null;
            const currentlyCorrect = isItemEffectiveCorrect(item, current);
            const target: SupervisorOverride = currentlyCorrect ? 'wrong' : 'correct';
            const nextValue: SupervisorOverride = target === (item.autoCorrect ? 'correct' : 'wrong') ? null : target;
            return { ...prev, [item.index]: nextValue };
        });
        setPreviewCopied(false);
    };

    const handleResetOverride = (index: number) => {
        setOverrides((prev) => {
            const next = { ...prev };
            delete next[index];
            return next;
        });
        setPreviewCopied(false);
    };

    const copyPreviewText = useMemo(() => {
        if (!checkResults) return '';
        return formatCopyPreview(checkResults, overrides);
    }, [checkResults, overrides]);

    const scoreSummary = useMemo(() => {
        if (!checkResults) return { correct: 0, total: 0, overridden: 0 };
        let correct = 0;
        let overridden = 0;
        for (const item of checkResults) {
            const ov = overrides[item.index];
            if (ov === 'correct' || ov === 'wrong') overridden++;
            if (isItemEffectiveCorrect(item, ov)) correct++;
        }
        return { correct, total: checkResults.length, overridden };
    }, [checkResults, overrides]);

    const handleCopyPreview = async () => {
        if (!copyPreviewText) return;
        await navigator.clipboard.writeText(copyPreviewText);
        setPreviewCopied(true);
        setTimeout(() => setPreviewCopied(false), 1500);
    };

    const totalQuestionsAcrossTabs = fullDbPool.length;

    return (
        <div className="flex flex-col gap-6 animate-in fade-in duration-300">
            {/* Header + Difficulty Sub-tabs */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-brand-100 rounded-xl flex items-center justify-center text-brand-600 text-xl shadow-inner shrink-0">
                            🛡️
                        </div>
                        <div>
                            <h2 className="text-sm font-black text-neutral-800 uppercase tracking-tight">
                                Supervisor Dashboard
                            </h2>
                            <p className="text-[10px] font-mono text-neutral-500">
                                Randomized {QUESTIONS_PER_SET} unique-category questions &amp; DB answer + category checker
                            </p>
                        </div>
                    </div>
                    <span className="text-[10px] font-mono font-bold uppercase tracking-wider px-2.5 py-1 rounded-lg bg-neutral-100 border border-neutral-300 text-neutral-600">
                        {totalQuestionsAcrossTabs} Total Questions
                    </span>
                </div>

                {/* Sub-tabs: Easy / Medium / Hard / Very Hard */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {SUPERVISOR_DIFFICULTIES.map((diff) => {
                        const active = activeDifficulty === diff;
                        const count = normalizedData[diff].length;
                        return (
                            <button
                                key={diff}
                                type="button"
                                onClick={() => handleSelectDifficulty(diff)}
                                className={`px-4 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-all border shadow-sm flex items-center justify-center gap-2 ${
                                    active
                                        ? 'bg-brand-500 text-white border-brand-600'
                                        : 'bg-neutral-50 text-neutral-600 border-neutral-300 hover:border-brand-300 hover:text-brand-500'
                                }`}
                            >
                                <span>{diff}</span>
                                <span
                                    className={`text-[10px] font-mono px-1.5 py-0.5 rounded-md ${
                                        active ? 'bg-white/20 text-white' : 'bg-neutral-200/80 text-neutral-600'
                                    }`}
                                >
                                    {count}
                                </span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* Randomized Questions Panel */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                            {activeDifficulty} — {activeQuestions.length} Questions
                        </h3>
                        {currentPool.length > 0 && currentPool.length < QUESTIONS_PER_SET && (
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-600 border border-amber-500/30">
                                Only {currentPool.length} in sheet
                            </span>
                        )}
                        {currentPool.length >= QUESTIONS_PER_SET && uniqueCategoryCount > 0 && uniqueCategoryCount < QUESTIONS_PER_SET && (
                            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-600 border border-amber-500/30">
                                Only {uniqueCategoryCount} unique categories
                            </span>
                        )}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                        <button
                            type="button"
                            onClick={() => setShowAnswers((prev) => !prev)}
                            disabled={activeQuestions.length === 0}
                            className="px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border border-neutral-300 bg-neutral-50 text-neutral-700 hover:bg-neutral-200 disabled:opacity-40 transition-colors"
                        >
                            {showAnswers ? 'Hide Answers' : 'Show Answers'}
                        </button>
                        <button
                            type="button"
                            onClick={handleReroll}
                            disabled={currentPool.length === 0}
                            className="px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider border border-neutral-300 bg-neutral-50 text-neutral-700 hover:bg-neutral-200 disabled:opacity-40 transition-colors"
                        >
                            🔀 New {QUESTIONS_PER_SET}
                        </button>
                        <button
                            type="button"
                            onClick={handleCopyQuestions}
                            disabled={activeQuestions.length === 0}
                            className="px-3 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-40 transition-colors shadow-sm"
                        >
                            {questionsCopied ? 'Copied ✓' : 'Copy Questions'}
                        </button>
                    </div>
                </div>

                {activeQuestions.length === 0 ? (
                    <div className="p-8 rounded-xl border border-dashed border-neutral-300 bg-neutral-50 text-center">
                        <p className="text-sm font-bold text-neutral-700">
                            No questions synced for &ldquo;{activeDifficulty}&rdquo; yet.
                        </p>
                        <p className="text-[11px] font-mono text-neutral-500 mt-1">
                            Click Sync DB once questions are added to the Google Sheet.
                        </p>
                    </div>
                ) : (
                    <ol className="flex flex-col gap-2.5">
                        {activeQuestions.map((q, idx) => (
                            <li
                                key={`${activeDifficulty}-${idx}-${q.question.slice(0, 24)}`}
                                className="p-3.5 rounded-xl border border-neutral-300 bg-neutral-50/80 flex flex-col gap-2"
                            >
                                <div className="flex items-start justify-between gap-3">
                                    <div className="flex items-start gap-2.5 min-w-0">
                                        <span className="shrink-0 w-6 h-6 rounded-lg bg-brand-500/15 text-brand-600 border border-brand-500/30 flex items-center justify-center text-xs font-black font-mono">
                                            {idx + 1}.
                                        </span>
                                        <p className="text-sm text-neutral-800 font-medium leading-relaxed break-words">
                                            {q.question}{' '}
                                            <span className="text-neutral-500 font-mono text-xs">(Category)</span>
                                        </p>
                                    </div>
                                    {q.category && (
                                        <span
                                            className="shrink-0 text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md bg-white border border-neutral-300 text-neutral-600"
                                            title="Actual category (hidden when copying questions)"
                                        >
                                            {q.category}
                                        </span>
                                    )}
                                </div>
                                {showAnswers && (
                                    <div className="pl-8 pt-1.5 border-t border-neutral-200 flex items-start gap-2 text-xs">
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-green-600 shrink-0 mt-0.5">
                                            Answer:
                                        </span>
                                        <span className="font-mono text-neutral-700 break-words">
                                            {q.answer}
                                            {q.category ? ` (${q.category})` : ''}
                                        </span>
                                    </div>
                                )}
                            </li>
                        ))}
                    </ol>
                )}
            </div>

            {/* Answer Checker Panel */}
            <div className="bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                        <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                            Answer Checker
                        </h3>
                        <p className="text-[10px] font-mono text-neutral-500 mt-0.5">
                            Paste answers in any order — matched against all {totalQuestionsAcrossTabs} DB entries for exact answer + (Category).
                        </p>
                    </div>
                    {parsedMeta && (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-md bg-neutral-100 border border-neutral-300 text-neutral-600">
                            Parsed: {parsedMeta.entries.length} {parsedMeta.mode === 'numbered' ? '(Numbered)' : '(Lines)'}
                        </span>
                    )}
                </div>

                <textarea
                    value={rawAnswers}
                    onChange={(e) => setRawAnswers(e.target.value)}
                    rows={7}
                    disabled={totalQuestionsAcrossTabs === 0}
                    placeholder={`Paste submitted answers here (any order)...\n\nExample:\n1. Buying a house. Budget: $1.5 Million. (Realestate)\n2. Selling ATM business. Price: $14 Million. (Business)`}
                    className="w-full bg-neutral-50 border border-neutral-300 rounded-xl p-3.5 text-sm font-mono text-neutral-800 outline-none focus:border-brand-500 transition-all resize-y placeholder:text-neutral-400 disabled:opacity-50"
                    spellCheck={false}
                />

                <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={handleCheckAnswers}
                            disabled={totalQuestionsAcrossTabs === 0 || !rawAnswers.trim()}
                            className="px-5 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider bg-brand-500 text-white hover:bg-brand-600 disabled:opacity-40 transition-all shadow-sm"
                        >
                            Check Answers
                        </button>
                        <button
                            type="button"
                            onClick={resetChecker}
                            disabled={!rawAnswers && !checkResults}
                            className="px-4 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider border border-neutral-300 bg-neutral-50 text-neutral-700 hover:bg-neutral-200 disabled:opacity-40 transition-colors"
                        >
                            Clear
                        </button>
                    </div>
                    {checkResults && (
                        <div className="flex items-center gap-2">
                            <span
                                className={`text-xs font-black font-mono px-3 py-1.5 rounded-xl border ${
                                    scoreSummary.correct === scoreSummary.total
                                        ? 'bg-green-500/15 text-green-600 border-green-500/30'
                                        : 'bg-brand-500/15 text-brand-600 border-brand-500/30'
                                }`}
                            >
                                {scoreSummary.correct} / {scoreSummary.total} Correct
                            </span>
                            {scoreSummary.overridden > 0 && (
                                <span className="text-[10px] font-mono font-bold px-2 py-1 rounded-lg bg-amber-500/15 text-amber-600 border border-amber-500/30">
                                    {scoreSummary.overridden} overridden
                                </span>
                            )}
                        </div>
                    )}
                </div>
            </div>

            {/* Results + Copy Preview */}
            {checkResults && (
                <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
                    {/* Detailed Breakdown */}
                    <div className="lg:col-span-3 bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-3">
                        <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                            Evaluation Details
                        </h3>

                        <div className="flex flex-col gap-2.5">
                            {checkResults.map((item) => {
                                const override = overrides[item.index] ?? null;
                                const isCorrect = isItemEffectiveCorrect(item, override);
                                return (
                                    <div
                                        key={`${item.index}-${item.submittedNumber}`}
                                        className={`p-3.5 rounded-xl border flex flex-col gap-2 transition-colors ${
                                            isCorrect
                                                ? 'bg-green-500/10 border-green-500/30'
                                                : 'bg-red-500/10 border-red-500/30'
                                        }`}
                                    >
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="flex items-start gap-2 min-w-0">
                                                <span className="text-base leading-none mt-0.5" aria-label={isCorrect ? 'Correct' : 'Wrong'}>
                                                    {isCorrect ? '✅' : '❌'}
                                                </span>
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className="text-xs font-black font-mono text-neutral-800">
                                                            #{item.submittedNumber}
                                                        </span>
                                                        {item.matched ? (
                                                            <span className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-white/80 border border-neutral-300 text-neutral-600">
                                                                {item.matchIsActive ? `Active · ${item.matchDifficulty}` : item.matchDifficulty}
                                                            </span>
                                                        ) : (
                                                            <span className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-red-500/20 text-red-600 border border-red-500/30">
                                                                Not in DB
                                                            </span>
                                                        )}
                                                        {item.matched && (
                                                            <>
                                                                <span
                                                                    className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                                                                        item.answerMatch
                                                                            ? 'bg-green-500/15 text-green-600 border-green-500/30'
                                                                            : 'bg-red-500/15 text-red-600 border-red-500/30'
                                                                    }`}
                                                                >
                                                                    Answer {item.answerMatch ? '✓' : '✗'}
                                                                </span>
                                                                <span
                                                                    className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                                                                        item.categoryMatch
                                                                            ? 'bg-green-500/15 text-green-600 border-green-500/30'
                                                                            : 'bg-red-500/15 text-red-600 border-red-500/30'
                                                                    }`}
                                                                >
                                                                    Category {item.categoryMatch ? '✓' : '✗'}
                                                                </span>
                                                            </>
                                                        )}
                                                        {override && (
                                                            <span className="text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-600 border border-amber-500/30">
                                                                Manual Override
                                                            </span>
                                                        )}
                                                    </div>
                                                    {item.question && (
                                                        <p className="text-xs text-neutral-600 mt-0.5 break-words">
                                                            {item.question}
                                                        </p>
                                                    )}
                                                </div>
                                            </div>

                                            <div className="flex items-center gap-1.5 shrink-0">
                                                <button
                                                    type="button"
                                                    onClick={() => handleToggleOverride(item)}
                                                    className="px-2 py-1 rounded-md text-[10px] font-bold border border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-200 transition-colors"
                                                    title={isCorrect ? 'Manually mark wrong' : 'Manually mark correct'}
                                                >
                                                    {isCorrect ? 'Mark ❌' : 'Mark ✅'}
                                                </button>
                                                {override && (
                                                    <button
                                                        type="button"
                                                        onClick={() => handleResetOverride(item.index)}
                                                        className="px-2 py-1 rounded-md text-[10px] font-bold border border-neutral-300 bg-neutral-100 text-neutral-600 hover:bg-neutral-200 transition-colors"
                                                        title="Revert to automatic result"
                                                    >
                                                        Reset
                                                    </button>
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex flex-col gap-1 pl-6 text-xs font-mono">
                                            <div className="break-words">
                                                <span className="text-[10px] font-bold uppercase tracking-wider text-neutral-500 mr-1.5">
                                                    Submitted:
                                                </span>
                                                <span className="text-neutral-800 whitespace-pre-wrap">
                                                    {item.submittedAnswer || <span className="italic text-neutral-500">(empty)</span>}
                                                </span>
                                                {item.submittedCategory && (
                                                    <span
                                                        className={`ml-1 font-semibold ${
                                                            item.matched && !item.categoryMatch
                                                                ? 'text-red-600'
                                                                : 'text-neutral-600'
                                                        }`}
                                                    >
                                                        ({item.submittedCategory})
                                                    </span>
                                                )}
                                            </div>

                                            {item.matched && !item.answerMatch && (
                                                <div className="break-words pt-0.5">
                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-600 mr-1.5">
                                                        Mistakes:
                                                    </span>
                                                    <InlineDiffView
                                                        submitted={item.submittedAnswer}
                                                        expected={item.expectedAnswer}
                                                    />
                                                </div>
                                            )}

                                            {item.matched && (!item.answerMatch || !item.categoryMatch || !isCorrect) && (
                                                <div className="break-words">
                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-green-600 mr-1.5">
                                                        Expected:
                                                    </span>
                                                    <span className="text-neutral-800 whitespace-pre-wrap">
                                                        {item.expectedAnswer}
                                                        {item.expectedCategory ? ` (${item.expectedCategory})` : ''}
                                                    </span>
                                                </div>
                                            )}

                                            {!item.autoCorrect && item.hint && (
                                                <span className="text-[10px] font-sans font-semibold text-amber-600 mt-0.5">
                                                    {item.hint}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* Copy Preview */}
                    <div className="lg:col-span-2 bg-white border border-neutral-300 rounded-2xl p-5 shadow-sm flex flex-col gap-3 h-fit lg:sticky lg:top-6">
                        <div className="flex items-center justify-between gap-2">
                            <div>
                                <h3 className="text-xs font-black text-neutral-800 uppercase tracking-widest">
                                    Copy Preview
                                </h3>
                                <p className="text-[10px] font-mono text-neutral-500 mt-0.5">
                                    Correct: ✅ · Wrong: ❌ + answer (Category)
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={handleCopyPreview}
                                className="px-3.5 py-1.5 rounded-lg text-[10px] font-bold uppercase tracking-wider bg-brand-500 text-white hover:bg-brand-600 transition-colors shadow-sm shrink-0"
                            >
                                {previewCopied ? 'Copied ✓' : 'Copy Preview'}
                            </button>
                        </div>

                        <pre className="p-4 rounded-xl bg-neutral-50 border border-neutral-300 text-sm font-mono text-neutral-800 whitespace-pre-wrap break-words leading-relaxed select-all">
                            {copyPreviewText}
                        </pre>
                    </div>
                </div>
            )}
        </div>
    );
}

const MemoSupervisorTab = memo(SupervisorTab);
export default MemoSupervisorTab;
