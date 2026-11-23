const assert = require('node:assert/strict');
const test = require('node:test');
const { extractCarNameChanges, resolveCarName } = require('./car_names');
const bundledChanges = require('./car_name_changes.json');

test('extracts every repeated old/new column pair and ignores incomplete rows', () => {
    const changes = extractCarNameChanges({
        CARS: [['A', 'STATE VALUE'], ['Adder', '$2.600.000']],
        'Car Name Changed': [
            ['A', null, 'B'],
            ['Old Car Name', 'New Car Name', 'Old Car Name', 'New Car Name'],
            ['Truffade Chiron', 'Truffade Eclat', 'Annis 350Z', 'Annis Falcon R'],
            [null, 'No old name', 'Incomplete'],
            ['----', '----'],
        ],
    });
    assert.deepEqual(changes, {
        'Truffade Chiron': 'Truffade Eclat',
        'Annis 350Z': 'Annis Falcon R',
    });
});

test('converts all 105 published old names to their exact new names', () => {
    assert.equal(Object.keys(bundledChanges).length, 105);
    for (const [oldName, newName] of Object.entries(bundledChanges)) {
        assert.equal(resolveCarName(oldName, bundledChanges), newName);
        assert.equal(resolveCarName(newName, bundledChanges), newName);
    }
});

test('matches old names regardless of case and extra whitespace', () => {
    assert.equal(resolveCarName('  truffade   CHIRON  ', bundledChanges), 'Truffade Eclat');
    assert.equal(resolveCarName('annis rx-7 (fd)', bundledChanges), 'Annis Vellum R-Spec');
});

test('preserves custom names and generic descriptions without partial replacement', () => {
    for (const name of ['Adder', 'a car', 'an electric car', 'Custom Chiron', '']) {
        assert.equal(resolveCarName(name, bundledChanges), name);
    }
});
