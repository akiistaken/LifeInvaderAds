/** @param {string} name */
function normalizeCarName(name) {
    return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Read the repeated Old Car Name / New Car Name column pairs in the workbook.
 * @param {Record<string, unknown>} sheets
 * @returns {Record<string, string>}
 */
function extractCarNameChanges(sheets) {
    const changes = {};
    for (const rows of Object.values(sheets)) {
        if (!Array.isArray(rows)) continue;
        const headerIndex = rows.findIndex(row => Array.isArray(row) && row.some(cell =>
            typeof cell === 'string' && normalizeCarName(cell) === 'old car name'));
        if (headerIndex < 0) continue;
        const headers = rows[headerIndex];
        const columns = [];
        for (let column = 0; column < headers.length - 1; column++) {
            if (typeof headers[column] === 'string' && typeof headers[column + 1] === 'string' &&
                normalizeCarName(headers[column]) === 'old car name' &&
                normalizeCarName(headers[column + 1]) === 'new car name') columns.push(column);
        }
        for (const row of rows.slice(headerIndex + 1)) {
            if (!Array.isArray(row)) continue;
            for (const column of columns) {
                const oldName = row[column];
                const newName = row[column + 1];
                if (typeof oldName === 'string' && typeof newName === 'string' &&
                    oldName.trim() && newName.trim() && oldName.trim() !== '----' && newName.trim() !== '----') {
                    changes[oldName.trim()] = newName.trim();
                }
            }
        }
    }
    return changes;
}

/**
 * Preserve custom names and generic vehicle descriptions when no alias matches.
 * @param {string} name
 * @param {Record<string, string>} changes
 * @returns {string}
 */
function resolveCarName(name, changes) {
    const normalized = normalizeCarName(name);
    for (const [oldName, newName] of Object.entries(changes)) {
        if (normalizeCarName(oldName) === normalized || normalizeCarName(newName) === normalized) return newName;
    }
    return name.trim();
}

module.exports = { extractCarNameChanges, normalizeCarName, resolveCarName };
