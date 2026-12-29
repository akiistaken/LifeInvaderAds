const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    pickRandomQuestions,
    parseSubmittedEntries,
    splitAnswerAndCategory,
    evaluateAgainstDatabase,
    formatQuestionsForCopy,
    formatCopyPreview,
    computeWordDiff,
} = require('./web/src/lib/supervisor.ts');

const sampleDb = [
    { difficulty: 'Easy', isActive: true, question: 'need house 1.5mil', answer: 'Buying a house. Budget: $1.5 Million.', category: 'Realestate' },
    { difficulty: 'Easy', isActive: true, question: 'selling atm 14m fcfs', answer: 'Selling ATM business. Price: $14 Million.', category: 'Business' },
    { difficulty: 'Easy', isActive: false, question: 'selling full r34', answer: 'Selling \u201CAnnis Elegy R34\u201D in full configuration.', category: 'Auto' },
    { difficulty: 'Very Hard', isActive: false, question: 'cannabis seeds', answer: 'Cannot promote illegal items. Blacklist for 5 days (cannabis seeds)', category: 'Reject' },
];

test('pickRandomQuestions enforces unique categories across 100+ questions and falls back gracefully', () => {
    const bigPool = [];
    for (let c = 0; c < 10; c++) {
        for (let q = 0; q < 14; q++) {
            bigPool.push({
                question: `Cat${c}-Q${q}`,
                answer: `Cat${c}-A${q}`,
                category: q % 2 === 0 ? `Category ${c}` : `  category ${c}  `,
            });
        }
    }
    for (let trial = 0; trial < 20; trial++) {
        const picked = pickRandomQuestions(bigPool, 7);
        assert.equal(picked.length, 7);
        assert.equal(new Set(picked.map((q) => q.question)).size, 7);
        assert.equal(new Set(picked.map((q) => q.category.trim().toLowerCase())).size, 7);
    }

    const limitedCatPool = [];
    for (let c = 0; c < 3; c++) {
        for (let q = 0; q < 20; q++) {
            limitedCatPool.push({ question: `L${c}-${q}`, answer: `A${c}-${q}`, category: `Cat${c}` });
        }
    }
    const fallbackPicked = pickRandomQuestions(limitedCatPool, 7);
    assert.equal(fallbackPicked.length, 7);
    assert.equal(new Set(fallbackPicked.map((q) => q.question)).size, 7);
    assert.equal(new Set(fallbackPicked.map((q) => q.category)).size, 3);
});

test('formatQuestionsForCopy hardcodes literal (Category) placeholder', () => {
    assert.equal(
        formatQuestionsForCopy(sampleDb.slice(0, 2)),
        '1. need house 1.5mil (Category)\n2. selling atm 14m fcfs (Category)'
    );
});

test('parseSubmittedEntries handles any order, numbered multi-line, and plain lines', () => {
    const raw = `
5. Selling ATM business. Price: $14 Million. (Business)
2) Buying a house. Budget: $1.5 Million. (Realestate)
`;
    const parsed = parseSubmittedEntries(raw);
    assert.equal(parsed.mode, 'numbered');
    assert.deepEqual(parsed.entries, [
        { number: 5, raw: 'Selling ATM business. Price: $14 Million. (Business)' },
        { number: 2, raw: 'Buying a house. Budget: $1.5 Million. (Realestate)' },
    ]);

    const plain = `\nFirst line\n\nSecond line\n`;
    const parsedPlain = parseSubmittedEntries(plain);
    assert.equal(parsedPlain.mode, 'lines');
    assert.deepEqual(parsedPlain.entries, [
        { number: 1, raw: 'First line' },
        { number: 2, raw: 'Second line' },
    ]);
});

test('splitAnswerAndCategory peels only the final category parentheses', () => {
    assert.deepEqual(
        splitAnswerAndCategory('Cannot promote illegal items. Blacklist for 5 days (cannabis seeds) (Reject)'),
        { answerText: 'Cannot promote illegal items. Blacklist for 5 days (cannabis seeds)', category: 'Reject' }
    );
    assert.deepEqual(
        splitAnswerAndCategory('Buying a house. Budget: $1.5 Million.'),
        { answerText: 'Buying a house. Budget: $1.5 Million.', category: '' }
    );
});

test('evaluateAgainstDatabase grades in any order, verifies category, and preserves parens in answers', () => {
    const entries = parseSubmittedEntries([
        // Out of order + from another tab + exact answer + exact category -> CORRECT
        '1. Cannot promote illegal items. Blacklist for 5 days (cannabis seeds) (Reject)',
        // Exact answer ending in parens, category OMITTED -> WRONG (missing category, NOT mangled answer)
        '2. Cannot promote illegal items. Blacklist for 5 days (cannabis seeds)',
        // Exact answer, WRONG category -> WRONG
        '3. Selling ATM business. Price: $14 Million. (Auto)',
        // Straight quotes + wrong category -> WRONG with closest DB match & hints
        '4. Selling "Annis Elegy R34" in full configuration. (Business)',
        // Completely unrelated gibberish -> UNMATCHED
        '5. zzzzz qqqqq xxxxx',
    ].join('\n')).entries;

    const results = evaluateAgainstDatabase(sampleDb, entries);

    assert.equal(results[0].autoCorrect, true);
    assert.equal(results[0].answerMatch, true);
    assert.equal(results[0].categoryMatch, true);
    assert.equal(results[0].matchDifficulty, 'Very Hard');

    assert.equal(results[1].autoCorrect, false);
    assert.equal(results[1].answerMatch, true);
    assert.equal(results[1].categoryMatch, false);
    assert.equal(results[1].submittedCategory, '');
    assert.match(results[1].hint, /Missing category/);

    assert.equal(results[2].autoCorrect, false);
    assert.equal(results[2].answerMatch, true);
    assert.equal(results[2].categoryMatch, false);
    assert.match(results[2].hint, /Wrong category/);

    assert.equal(results[3].autoCorrect, false);
    assert.equal(results[3].matched, true);
    assert.equal(results[3].answerMatch, false);
    assert.equal(results[3].categoryMatch, false);
    assert.equal(results[3].expectedAnswer, 'Selling \u201CAnnis Elegy R34\u201D in full configuration.');
    assert.match(results[3].hint, /quote style/);
    assert.match(results[3].hint, /Wrong category/);

    assert.equal(results[4].matched, false);
    assert.equal(results[4].status, 'unmatched');

    assert.equal(
        formatCopyPreview(results),
        [
            '1. \u2705',
            '2. \u274C Cannot promote illegal items. Blacklist for 5 days (cannabis seeds) (Reject)',
            '3. \u274C Selling ATM business. Price: $14 Million. (Business)',
            '4. \u274C Selling \u201CAnnis Elegy R34\u201D in full configuration. (Auto)',
            '5. \u274C No matching answer found in database',
        ].join('\n')
    );

    // Manual override updates copy preview
    assert.equal(
        formatCopyPreview(results, { 2: 'correct' }).split('\n')[2],
        '3. \u2705'
    );
});

test('computeWordDiff highlights changed and missing words cleanly', () => {
    const diff = computeWordDiff(
        'Selling house Budget $1.5 Million.',
        'Buying a house. Budget: $1.5 Million.'
    );
    assert.ok(diff.some((d) => d.type === 'delete' && d.text.includes('Selling')));
    assert.ok(diff.some((d) => d.type === 'insert' && d.text.includes('Buying')));
    assert.ok(diff.some((d) => d.type === 'equal' && d.text.includes('$1.5 Million.')));
});
