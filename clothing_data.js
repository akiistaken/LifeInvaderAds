const CLOTHING_HEADERS = new Set([
    'TOP', 'PANTS', 'SHOES', 'ACCESSORY', 'ANIMATED ACCESSORY',
    'HEADWEAR/MASK', 'WATCH', 'BACKPACK SKINS', 'SETS',
]);

/**
 * Read clothing categories by their headers, excluding the brand-comparison notes.
 * @param {Record<string, unknown>} sheets
 * @returns {string[]}
 */
function extractClothing(sheets) {
    const rows = sheets['CLOTHING LIST'] || sheets.CLOTHING;
    if (!Array.isArray(rows) || !Array.isArray(rows[0])) return [];
    const columns = [];
    rows[0].forEach((header, column) => {
        if (typeof header === 'string' && CLOTHING_HEADERS.has(header.trim().replace(/\s+/g, ' ').toUpperCase())) {
            columns.push(column);
        }
    });
    // Older CLOTHING sheets used alternating item/value columns.
    if (columns.length === 0 && !sheets['CLOTHING LIST']) {
        for (let column = 0; column < rows[0].length; column += 2) columns.push(column);
    }
    const clothing = new Set();
    for (const row of rows.slice(1)) {
        if (!Array.isArray(row)) continue;
        for (const column of columns) {
            const cell = row[column];
            if (typeof cell === 'string' && cell.trim() && cell.trim() !== '----') clothing.add(cell.trim());
        }
    }
    return [...clothing].sort();
}

module.exports = { extractClothing };
