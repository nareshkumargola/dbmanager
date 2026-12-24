const test = require('node:test');
const assert = require('node:assert/strict');
const { addDefaultRowLimit, limitEditorResults, MAX_RESULT_ROWS } = require('../utils/mysqlEditorQuery');

test('bounds unbounded MySQL SELECTs and preserves trailing semicolons', () => {
  assert.deepEqual(addDefaultRowLimit('SELECT * FROM `ledger master`;;'), {
    query: `SELECT * FROM \`ledger master\` LIMIT ${MAX_RESULT_ROWS + 1};;`,
    limited: true,
  });
  assert.equal(addDefaultRowLimit('WITH ledger AS (SELECT * FROM entries) SELECT * FROM ledger').query,
    `WITH ledger AS (SELECT * FROM entries) SELECT * FROM ledger LIMIT ${MAX_RESULT_ROWS + 1}`);
});

test('does not add limits inside string literals or existing/multiple statements', () => {
  assert.equal(addDefaultRowLimit("SELECT 'limit; here' AS note -- LIMIT 2\n;").limited, true);
  assert.equal(addDefaultRowLimit('SELECT * FROM ledger LIMIT 500').limited, false);
  assert.equal(addDefaultRowLimit('SELECT 1; SELECT 2').limited, false);
  assert.equal(addDefaultRowLimit('SELECT * FROM ledger INTO OUTFILE \'/tmp/ledger.csv\'').limited, false);
});

test('truncates the editor response to 1,000 rows and reports whether more exist', () => {
  const rows = Array.from({ length: MAX_RESULT_ROWS + 1 }, (_, index) => ({ id: index + 1 }));
  const limited = limitEditorResults(rows, true);
  assert.equal(limited.results.length, MAX_RESULT_ROWS);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limitEditorResults(rows.slice(0, MAX_RESULT_ROWS), true), {
    results: rows.slice(0, MAX_RESULT_ROWS),
    truncated: false,
  });
});
