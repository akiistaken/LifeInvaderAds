const assert = require('node:assert/strict');
const test = require('node:test');
const { extractClothing } = require('./clothing_data');

test('includes sets beyond the first eight columns without importing brand notes', () => {
    const clothing = extractClothing({
        'CLOTHING LIST': [
            ['TOP', 'PANTS', 'SHOES', 'ACCESSORY', 'ANIMATED ACCESSORY', 'HEADWEAR/MASK', 'WATCH', 'BACKPACK SKINS', 'SETS', null, 'Brand Comparison'],
            ['hoodie', 'pants', 'shoes', 'chain', 'animated crown', 'mask', 'watch', 'backpack skin', 'Bersace set', null, 'REAL'],
            [null, null, null, null, null, null, null, null, ' luminous OFF set ', null, 'Adidas'],
            ['hoodie', '', '----', 100, null, null, null, null, 'Bersace set', null, 'Only use fake brands'],
        ],
    });
    assert.deepEqual(clothing, [
        'Bersace set', 'animated crown', 'backpack skin', 'chain', 'hoodie',
        'luminous OFF set', 'mask', 'pants', 'shoes', 'watch',
    ].sort());
});

test('uses category headers when the spreadsheet columns move', () => {
    assert.deepEqual(extractClothing({
        'CLOTHING LIST': [
            ['Brand Comparison', ' sets ', null, 'TOP'],
            ['REAL', 'Alvin Lein set', 'Comment', 'T-shirt'],
        ],
    }), ['Alvin Lein set', 'T-shirt']);
});

test('all sets in the bundled spreadsheet are available as clothing', () => {
    const sheets = require('./items.json');
    const rows = sheets['CLOTHING LIST'];
    const setColumn = rows[0].indexOf('SETS');
    assert(setColumn >= 0);
    const clothing = extractClothing(sheets);
    const sets = rows.slice(1).map(row => row[setColumn]).filter(value => typeof value === 'string' && value.trim() && value.trim() !== '----');
    assert(sets.length > 0);
    for (const name of sets) assert(clothing.includes(name.trim()), `Missing clothing set: ${name}`);
    for (const note of ['REAL', 'FAKE', 'Brand Comparison', 'Adidas', 'Bersace']) assert(!clothing.includes(note));
});

test('handles legacy clothing sheets and missing data', () => {
    assert.deepEqual(extractClothing({ CLOTHING: [['Name', 'Value'], ['hoodie', '$100']] }), ['hoodie']);
    assert.deepEqual(extractClothing({}), []);
    assert.deepEqual(extractClothing({ 'CLOTHING LIST': [null] }), []);
});
