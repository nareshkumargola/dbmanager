const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildTablePage,
  parseTablePagination,
  quoteMySqlIdentifier,
  quoteQualifiedSqlIdentifier,
} = require('../utils/tablePagination');

test('accepts supported page sizes and defaults to the first 250 rows', () => {
  assert.deepEqual(parseTablePagination(), { limit: 250, offset: 0 });
  assert.deepEqual(parseTablePagination({ limit: '500', offset: '750' }), { limit: 500, offset: 750 });
  assert.deepEqual(parseTablePagination({ limit: 1000, offset: 0 }), { limit: 1000, offset: 0 });
});

test('rejects unsupported page sizes and invalid offsets', () => {
  assert.throws(() => parseTablePagination({ limit: 100 }), { statusCode: 400 });
  assert.throws(() => parseTablePagination({ limit: 250, offset: -1 }), { statusCode: 400 });
  assert.throws(() => parseTablePagination({ limit: 250, offset: '1.5' }), { statusCode: 400 });
});

test('uses the extra fetched row to indicate whether another page exists', () => {
  assert.deepEqual(buildTablePage([1, 2, 3], 2, 4), {
    rows: [1, 2],
    pagination: { limit: 2, offset: 4, hasMore: true, nextOffset: 6 },
  });
  assert.deepEqual(buildTablePage([1], 2, 0), {
    rows: [1],
    pagination: { limit: 2, offset: 0, hasMore: false, nextOffset: 1 },
  });
});

test('quotes table identifiers for MySQL and schema-qualified SQL engines', () => {
  assert.equal(quoteMySqlIdentifier('odd`table'), '`odd``table`');
  assert.equal(quoteQualifiedSqlIdentifier('odd.schema"part.table'), '"odd"."schema""part"."table"');
  assert.throws(() => quoteQualifiedSqlIdentifier('schema..table'), { statusCode: 400 });
});
