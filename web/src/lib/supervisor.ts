export const SUPERVISOR_DIFFICULTIES = ['Easy', 'Medium', 'Hard', 'Very Hard'] as const;

export type SupervisorDifficulty = (typeof SUPERVISOR_DIFFICULTIES)[number];

export type SupervisorQuestion = {
    question: string;
    answer: string;
    category: string;
};

export type SupervisorQuestionRef = SupervisorQuestion & {
    difficulty: string;
    isActive?: boolean;
};

export type SupervisorData = Record<string, SupervisorQuestion[]>;

export type SupervisorOverride = 'correct' | 'wrong' | null;

export type ParsedSubmittedEntry = {
    number: number;
    raw: string;
};

export type ParsedSubmissionsResult = {
    entries: ParsedSubmittedEntry[];
    mode: 'numbered' | 'lines';
};

export type DiffSegment = {
    type: 'equal' | 'insert' | 'delete';
    text: string;
};

export type AnswerCheckItem = {
    index: number;
    submittedNumber: number;
    rawSubmitted: string;
    submittedAnswer: string;
    submittedCategory: string;
    matched: boolean;
    matchDifficulty: string | null;
    matchIsActive: boolean;
    similarity: number;
    question: string;
    expectedAnswer: string;
    expectedCategory: string;
    answerMatch: boolean;
    categoryMatch: boolean;
    autoCorrect: boolean;
    status: 'correct' | 'wrong' | 'unmatched';
    hint: string | null;
};

function shuffleInPlace<T>(arr: T[], rng: () => number): T[] {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}

/**
 * Returns up to `count` unique randomized questions while ensuring categories
 * do not repeat when enough distinct categories exist. Scales cleanly to
 * 100s/1000s of questions (O(n)).
 */
export function pickRandomQuestions(
    pool: SupervisorQuestion[],
    count = 7,
    rng: () => number = Math.random
): SupervisorQuestion[] {
    if (!Array.isArray(pool) || pool.length === 0 || count <= 0) return [];
    const target = Math.min(count, pool.length);

    const buckets = new Map<string, SupervisorQuestion[]>();
    pool.forEach((q, idx) => {
        const normalizedCat = (q.category ?? '').trim().toLowerCase();
        const key = normalizedCat ? `cat:${normalizedCat}` : `uncat:${idx}`;
        const list = buckets.get(key);
        if (list) list.push(q);
        else buckets.set(key, [q]);
    });

    const shuffledBuckets = shuffleInPlace(
        Array.from(buckets.values(), (list) => shuffleInPlace(list.slice(), rng)),
        rng
    );

    const picked: SupervisorQuestion[] = [];
    let round = 0;
    while (picked.length < target) {
        let addedInRound = false;
        for (const bucket of shuffledBuckets) {
            if (round < bucket.length) {
                picked.push(bucket[round]);
                addedInRound = true;
                if (picked.length >= target) break;
            }
        }
        if (!addedInRound) break;
        round++;
    }

    return picked;
}

const NUMBERED_PREFIX_RE = /^(?:[AaQq]\s*)?#?(\d{1,3})\s*[.):\-]\s+(.*)$/;
const TRAILING_CATEGORY_RE = /\s*\(([^()]+)\)\s*$/;

/**
 * Parses a pasted block of submitted answers into ordered entries regardless of
 * question numbering order. Supports numbered items (e.g. "1. ...", "5) ...",
 * "Q3: ...") including multi-line continuations, or plain line-by-line pastes.
 */
export function parseSubmittedEntries(rawText: string): ParsedSubmissionsResult {
    const normalized = (rawText || '').replace(/\r\n?/g, '\n');
    const rawLines = normalized.split('\n');

    const hasNumberedPrefix = rawLines.some((line) => NUMBERED_PREFIX_RE.test(line.trim()));

    if (hasNumberedPrefix) {
        const entries: ParsedSubmittedEntry[] = [];
        let current: ParsedSubmittedEntry | null = null;

        for (const line of rawLines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            const match = trimmed.match(NUMBERED_PREFIX_RE);
            if (match) {
                const num = Number(match[1]);
                const body = match[2].trim();
                current = { number: num, raw: body };
                entries.push(current);
                continue;
            }

            if (current) {
                current.raw = current.raw ? `${current.raw}\n${trimmed}` : trimmed;
            } else {
                entries.push({ number: entries.length + 1, raw: trimmed });
            }
        }

        return { entries, mode: 'numbered' };
    }

    const entries = rawLines
        .map((line) => line.trim())
        .filter(Boolean)
        .map((raw, idx) => ({ number: idx + 1, raw }));

    return { entries, mode: 'lines' };
}

/**
 * Splits a raw submission into answer text and trailing "(Category)".
 * Preserves parentheticals that are actually part of an answer (e.g.
 * "... Blacklist for 5 days (cannabis seeds) (Reject)" splits off "(Reject)").
 */
export function splitAnswerAndCategory(raw: string): { answerText: string; category: string } {
    const trimmed = (raw || '').trim();
    const match = trimmed.match(TRAILING_CATEGORY_RE);
    if (!match || match.index === undefined) {
        return { answerText: trimmed, category: '' };
    }
    const answerText = trimmed.slice(0, match.index).trim();
    if (!answerText) {
        return { answerText: trimmed, category: '' };
    }
    return { answerText, category: match[1].trim() };
}

function normalizeQuotes(text: string): string {
    return text.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
}

function collapseSpaces(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

function stripTrailingPeriod(text: string): string {
    return text.replace(/\.+$/, '');
}

function normalizeCategory(text: string): string {
    return collapseSpaces(text).toLowerCase();
}

function normalizeForSimilarity(text: string): string {
    return normalizeQuotes(text)
        .toLowerCase()
        .replace(/[^a-z0-9$\u2116]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function bigrams(str: string): Map<string, number> {
    const map = new Map<string, number>();
    if (str.length < 2) {
        if (str) map.set(str, 1);
        return map;
    }
    for (let i = 0; i < str.length - 1; i++) {
        const bg = str.slice(i, i + 2);
        map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
}

function diceSimilarity(a: string, b: string): number {
    const na = normalizeForSimilarity(a);
    const nb = normalizeForSimilarity(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;

    // Combine token overlap and character bigram Dice for accurate typo/word matching
    const tokensA = na.split(' ');
    const tokensB = nb.split(' ');
    const countB = new Map<string, number>();
    for (const t of tokensB) countB.set(t, (countB.get(t) || 0) + 1);
    let tokenHits = 0;
    for (const t of tokensA) {
        const c = countB.get(t) || 0;
        if (c > 0) {
            tokenHits++;
            countB.set(t, c - 1);
        }
    }
    const tokenDice = (2 * tokenHits) / (tokensA.length + tokensB.length);

    const bgA = bigrams(na);
    const bgB = bigrams(nb);
    let bgHits = 0;
    for (const [k, v] of bgA.entries()) {
        bgHits += Math.min(v, bgB.get(k) || 0);
    }
    const totalA = Math.max(1, na.length - 1);
    const totalB = Math.max(1, nb.length - 1);
    const bgDice = (2 * bgHits) / (totalA + totalB);

    return tokenDice * 0.45 + bgDice * 0.55;
}

/**
 * Provides a non-grading diagnostic hint when an exact-match check fails.
 */
export function getMismatchHint(submitted: string, expected: string): string | null {
    const s = submitted.trim();
    const e = expected.trim();
    if (!s) return 'Unanswered';
    if (s === e) return null;

    if (s.toLowerCase() === e.toLowerCase()) {
        return 'Differs only by capitalization';
    }
    if (normalizeQuotes(s) === normalizeQuotes(e)) {
        return 'Differs only by quote style (\u201C \u201D vs ")';
    }
    if (collapseSpaces(s) === collapseSpaces(e)) {
        return 'Differs only by extra or missing spaces';
    }
    if (stripTrailingPeriod(s) === stripTrailingPeriod(e)) {
        return 'Differs only by trailing period';
    }

    const loose = (val: string) => stripTrailingPeriod(collapseSpaces(normalizeQuotes(val))).toLowerCase();
    if (loose(s) === loose(e)) {
        return 'Differs only by minor formatting (case, quotes, spaces, or period)';
    }

    return null;
}

function getCategoryMismatchHint(submittedCategory: string, expectedCategory: string): string | null {
    if (!expectedCategory.trim()) return null;
    if (!submittedCategory.trim()) return `Missing category (expected: ${expectedCategory})`;
    const ns = normalizeCategory(submittedCategory);
    const ne = normalizeCategory(expectedCategory);
    if (ns === ne) return null;
    if (ns.replace(/\s+/g, '') === ne.replace(/\s+/g, '')) {
        return `Category spacing mismatch (got: "${submittedCategory}", expected: "${expectedCategory}")`;
    }
    return `Wrong category (got: "${submittedCategory}", expected: "${expectedCategory}")`;
}

/**
 * Evaluates a flat list of submitted answers against the full database in ANY
 * order. Each entry is checked for both exact answer text and category match.
 * Non-exact answers are paired with the closest DB entry so mistakes can be
 * highlighted clearly.
 */
export function evaluateAgainstDatabase(
    dbPool: SupervisorQuestionRef[],
    entries: ParsedSubmittedEntry[]
): AnswerCheckItem[] {
    const EXACT_MATCH_THRESHOLD_PRIORITY = (ref: SupervisorQuestionRef) => (ref.isActive ? 0 : 1);
    const orderedPool = dbPool.slice().sort((a, b) => EXACT_MATCH_THRESHOLD_PRIORITY(a) - EXACT_MATCH_THRESHOLD_PRIORITY(b));

    const MIN_MATCH_SIMILARITY = 0.3;

    return entries.map((entry, index) => {
        const raw = (entry.raw ?? '').trim();
        if (!raw) {
            return {
                index,
                submittedNumber: entry.number,
                rawSubmitted: '',
                submittedAnswer: '',
                submittedCategory: '',
                matched: false,
                matchDifficulty: null,
                matchIsActive: false,
                similarity: 0,
                question: '',
                expectedAnswer: '',
                expectedCategory: '',
                answerMatch: false,
                categoryMatch: false,
                autoCorrect: false,
                status: 'unmatched',
                hint: 'Empty answer',
            };
        }

        const split = splitAnswerAndCategory(raw);

        // 1. Check for exact answer match against full DB
        //    Check BOTH split.answerText and raw (handles answers that naturally end
        //    with parentheses like "(cannabis seeds)" when the user omitted the category).
        const exactSplitMatches = orderedPool.filter((q) => split.answerText === q.answer.trim());
        const exactRawMatches = split.category ? orderedPool.filter((q) => raw === q.answer.trim()) : [];

        if (exactRawMatches.length > 0) {
            const best = exactRawMatches[0];
            const categoryMatch = !best.category.trim();
            return {
                index,
                submittedNumber: entry.number,
                rawSubmitted: raw,
                submittedAnswer: raw,
                submittedCategory: '',
                matched: true,
                matchDifficulty: best.difficulty,
                matchIsActive: Boolean(best.isActive),
                similarity: 1,
                question: best.question,
                expectedAnswer: best.answer.trim(),
                expectedCategory: best.category.trim(),
                answerMatch: true,
                categoryMatch,
                autoCorrect: categoryMatch,
                status: categoryMatch ? 'correct' : 'wrong',
                hint: categoryMatch ? null : getCategoryMismatchHint('', best.category.trim()),
            };
        }

        if (exactSplitMatches.length > 0) {
            const catMatchEntry = exactSplitMatches.find(
                (q) => !q.category.trim() || normalizeCategory(split.category) === normalizeCategory(q.category)
            );
            const best = catMatchEntry || exactSplitMatches[0];
            const categoryMatch = Boolean(catMatchEntry);
            return {
                index,
                submittedNumber: entry.number,
                rawSubmitted: raw,
                submittedAnswer: split.answerText,
                submittedCategory: split.category,
                matched: true,
                matchDifficulty: best.difficulty,
                matchIsActive: Boolean(best.isActive),
                similarity: 1,
                question: best.question,
                expectedAnswer: best.answer.trim(),
                expectedCategory: best.category.trim(),
                answerMatch: true,
                categoryMatch,
                autoCorrect: categoryMatch,
                status: categoryMatch ? 'correct' : 'wrong',
                hint: categoryMatch ? null : getCategoryMismatchHint(split.category, best.category.trim()),
            };
        }

        // 2. No exact match — find closest DB entry to diagnose mistakes
        let bestRef: SupervisorQuestionRef | null = null;
        let bestScore = 0;
        let useRawAsAnswer = false;

        for (const q of orderedPool) {
            const expected = q.answer.trim();
            const scoreSplit = diceSimilarity(split.answerText, expected);
            const scoreRaw = split.category ? diceSimilarity(raw, expected) : 0;
            const candidateUseRaw = scoreRaw > scoreSplit + 0.05;
            const candidateScore = Math.max(scoreSplit, scoreRaw);

            // Slight tie-breaker preference for active set items
            const adjusted = candidateScore + (q.isActive ? 0.005 : 0);
            if (adjusted > bestScore) {
                bestScore = adjusted;
                bestRef = q;
                useRawAsAnswer = candidateUseRaw;
            }
        }

        const rawBestScore = bestRef ? Math.min(1, bestScore - (bestRef.isActive ? 0.005 : 0)) : 0;

        if (!bestRef || rawBestScore < MIN_MATCH_SIMILARITY) {
            return {
                index,
                submittedNumber: entry.number,
                rawSubmitted: raw,
                submittedAnswer: split.answerText,
                submittedCategory: split.category,
                matched: false,
                matchDifficulty: null,
                matchIsActive: false,
                similarity: rawBestScore,
                question: '',
                expectedAnswer: '',
                expectedCategory: '',
                answerMatch: false,
                categoryMatch: false,
                autoCorrect: false,
                status: 'unmatched',
                hint: 'No matching answer found in database',
            };
        }

        const submittedAnswer = useRawAsAnswer ? raw : split.answerText;
        const submittedCategory = useRawAsAnswer ? '' : split.category;
        const expectedAnswer = bestRef.answer.trim();
        const expectedCategory = bestRef.category.trim();
        const categoryMatch =
            !expectedCategory || normalizeCategory(submittedCategory) === normalizeCategory(expectedCategory);

        const hints: string[] = [];
        const answerHint = getMismatchHint(submittedAnswer, expectedAnswer);
        if (answerHint) hints.push(answerHint);
        if (!categoryMatch) {
            const catHint = getCategoryMismatchHint(submittedCategory, expectedCategory);
            if (catHint) hints.push(catHint);
        }

        return {
            index,
            submittedNumber: entry.number,
            rawSubmitted: raw,
            submittedAnswer,
            submittedCategory,
            matched: true,
            matchDifficulty: bestRef.difficulty,
            matchIsActive: Boolean(bestRef.isActive),
            similarity: rawBestScore,
            question: bestRef.question,
            expectedAnswer,
            expectedCategory,
            answerMatch: false,
            categoryMatch,
            autoCorrect: false,
            status: 'wrong',
            hint: hints.length > 0 ? hints.join(' · ') : null,
        };
    });
}

export function isItemEffectiveCorrect(
    item: AnswerCheckItem,
    override: SupervisorOverride | undefined
): boolean {
    if (override === 'correct') return true;
    if (override === 'wrong') return false;
    return item.autoCorrect;
}

/**
 * Formats the active questions with the literal "(Category)" placeholder:
 *   "1. need house 1.5mil (Category)"
 */
export function formatQuestionsForCopy(questions: SupervisorQuestion[]): string {
    return questions.map((q, i) => `${i + 1}. ${q.question} (Category)`).join('\n');
}

/**
 * Formats the copy preview:
 *   correct -> "1. ✅"
 *   wrong   -> "2. ❌ <correct answer> (<category>)"
 */
export function formatCopyPreview(
    results: AnswerCheckItem[],
    overrides: Record<number, SupervisorOverride> = {}
): string {
    return results
        .map((item) => {
            const ok = isItemEffectiveCorrect(item, overrides[item.index]);
            const num = item.submittedNumber;
            if (ok) return `${num}. ✅`;
            if (!item.matched) return `${num}. ❌ No matching answer found in database`;
            const catSuffix = item.expectedCategory ? ` (${item.expectedCategory})` : '';
            return `${num}. ❌ ${item.expectedAnswer}${catSuffix}`;
        })
        .join('\n');
}

/**
 * Computes a whitespace-preserving token diff between submitted and expected
 * strings so every wrong, extra, or missing word/punctuation token stands out.
 */
export function computeWordDiff(submitted: string, expected: string): DiffSegment[] {
    const tokenize = (s: string) => s.match(/\s+|[^\s]+/g) || [];
    const a = tokenize(submitted);
    const b = tokenize(expected);
    const m = a.length;
    const n = b.length;

    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }

    const raw: DiffSegment[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (a[i] === b[j]) {
            raw.push({ type: 'equal', text: a[i] });
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            raw.push({ type: 'delete', text: a[i] });
            i++;
        } else {
            raw.push({ type: 'insert', text: b[j] });
            j++;
        }
    }
    while (i < m) raw.push({ type: 'delete', text: a[i++] });
    while (j < n) raw.push({ type: 'insert', text: b[j++] });

    // Merge consecutive segments of the same type for clean rendering
    const merged: DiffSegment[] = [];
    for (const seg of raw) {
        const last = merged[merged.length - 1];
        if (last && last.type === seg.type) last.text += seg.text;
        else merged.push({ ...seg });
    }
    return merged;
}
