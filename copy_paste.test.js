const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    calculateUkTime,
    formatUkTime,
    parseCopyPasteMatrix,
    normalizeCopyPasteData,
    detectPlaceholders,
    renderCopyPasteTemplate,
} = require('./web/src/lib/copy-paste.ts');

test('calculateUkTime handles GMT in winter and midnight rollover', () => {
    // 2026-01-15 22:30 UTC == 22:30 GMT -> +4h == 02:30 GMT next day (16/01/2026)
    const winterBase = new Date('2026-01-15T22:30:00Z');
    const nowResult = formatUkTime(winterBase, { includeTz: true }, winterBase);
    assert.equal(nowResult.time, '22:30');
    assert.equal(nowResult.tzName, 'GMT');
    assert.equal(nowResult.date, '15/01/2026');

    const plus4 = calculateUkTime(winterBase, 4, { includeDate: true, includeTz: true });
    assert.equal(plus4.time, '02:30');
    assert.equal(plus4.date, '16/01/2026');
    assert.equal(plus4.tzName, 'GMT');
    assert.equal(plus4.rolledOverDay, true);
    assert.equal(plus4.formatted, '16/01/2026 02:30 GMT');
});

test('calculateUkTime handles BST in summer automatically', () => {
    // 2026-07-15 10:15 UTC == 11:15 BST -> +4h == 15:15 BST
    const summerBase = new Date('2026-07-15T10:15:00Z');
    const plus4 = calculateUkTime(summerBase, 4, { includeTz: true });
    assert.equal(plus4.time, '15:15');
    assert.equal(plus4.tzName, 'BST');
    assert.equal(plus4.rolledOverDay, false);
    assert.equal(plus4.formatted, '15:15 BST');

    const twelveHour = calculateUkTime(summerBase, 4, { hour12: true, includeTz: true });
    assert.equal(twelveHour.time, '3:15 PM');
    assert.equal(twelveHour.formatted, '3:15 PM BST');
});

test('renderCopyPasteTemplate replaces Name, SSN, and UK time tokens', () => {
    const base = new Date('2026-07-15T10:00:00Z'); // 11:00 BST
    const output = renderCopyPasteTemplate(
        'Name: {Name} | SSN: [SSN] | Return at <Time> (Now: {Now}, +2h: {Time+2}, Date: {Date})',
        {
            name: 'John Doe',
            ssn: '123-45-6789',
            baseDate: base,
            offsetHours: 4,
            timeFormat: { includeTz: true },
        }
    );
    assert.equal(
        output,
        'Name: John Doe | SSN: 123-45-6789 | Return at 15:00 BST (Now: 11:00 BST, +2h: 13:00 BST, Date: 15/07/2026)'
    );
});

test('renderCopyPasteTemplate leaves Name/SSN placeholders when inputs are blank', () => {
    const base = new Date('2026-01-10T12:00:00Z');
    const output = renderCopyPasteTemplate('User: {Name} ({SSN}) at {Time}', {
        baseDate: base,
        offsetHours: 4,
    });
    assert.equal(output, 'User: {Name} ({SSN}) at 16:00');
});

test('renderCopyPasteTemplate applies exclusions and additions cleanly', () => {
    const base = new Date('2026-01-10T12:00:00Z');
    const output = renderCopyPasteTemplate(
        'Hello {Name}, please arrive by {Time}. Bring ID and badge.',
        {
            name: 'Alex',
            ssn: '9988',
            baseDate: base,
            offsetHours: 4,
            exclusions: ['and badge'],
            additions: ['SSN on file: {SSN}'],
            customAddition: 'Verified at {Now}',
        }
    );
    assert.equal(
        output,
        'Hello Alex, please arrive by 16:00. Bring ID.\nSSN on file: 9988\nVerified at 12:00'
    );
});

test('parseCopyPasteMatrix parses headers, lists, and fallback columns', () => {
    const matrix = [
        ['Title', 'Text', 'Category', 'Additions', 'Exclusions', 'Offset'],
        ['Greeting', 'Hi {Name}', 'General', 'Line A || Line B', 'optional part', '6'],
        ['', 'Plain body', '', '', '', ''],
    ];
    const items = parseCopyPasteMatrix(matrix);
    assert.equal(items.length, 2);
    assert.deepEqual(items[0], {
        title: 'Greeting',
        text: 'Hi {Name}',
        category: 'General',
        additions: ['Line A', 'Line B'],
        exclusions: ['optional part'],
        offsetHours: 6,
    });
    assert.deepEqual(items[1], { title: 'Snippet 2', text: 'Plain body' });

    // Positional fallback without recognized headers
    const fallback = parseCopyPasteMatrix([
        ['Quick Call', 'Call {Name} at {Time}'],
        ['Only Text', ''],
    ]);
    assert.equal(fallback.length, 1);
    assert.equal(fallback[0].title, 'Quick Call');
    assert.equal(fallback[0].text, 'Call {Name} at {Time}');
});

test('normalizeCopyPasteData and detectPlaceholders handle edge cases', () => {
    const normalized = normalizeCopyPasteData({
        General: [
            { title: '', text: 'Hello {Name}\nSSN: [SSN]\nAt {Time+4}' },
            { title: 'Empty', text: '   ' },
            null,
        ],
        Invalid: 'not-an-array',
    });
    assert.deepEqual(Object.keys(normalized), ['General']);
    assert.equal(normalized.General.length, 1);
    assert.equal(normalized.General[0].title, 'Hello {Name}');
    assert.deepEqual(detectPlaceholders(normalized.General[0].text), ['Name', 'SSN', 'Time']);
});
