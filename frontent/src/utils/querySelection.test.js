import assert from 'node:assert/strict';
import test from 'node:test';
import { getRunnableQuery } from './querySelection.js';

test('runs the complete statement at the cursor, including its WHERE clause', () => {
  const query = 'SELECT 1;\nSELECT id\nFROM users\nWHERE active = 1;\nSELECT 3;';
  const cursor = query.indexOf('active');

  assert.equal(getRunnableQuery(query, cursor, cursor), 'SELECT id\nFROM users\nWHERE active = 1;');
});

test('runs exactly the explicitly selected query text', () => {
  const query = 'SELECT 1;\nSELECT id FROM users WHERE active = 1;\nSELECT 3;';
  const start = query.indexOf('SELECT id');
  const end = query.indexOf(';\nSELECT 3') + 1;

  assert.equal(getRunnableQuery(query, start, end), 'SELECT id FROM users WHERE active = 1;');
});

test('does not split on semicolons inside quoted values or comments', () => {
  const query = "SELECT ';' AS value;\n-- ignore ; here\nSELECT $$;$$ AS body WHERE active = 1;";
  const cursor = query.indexOf('active');

  assert.equal(getRunnableQuery(query, cursor, cursor), '-- ignore ; here\nSELECT $$;$$ AS body WHERE active = 1;');
});

test('uses the entire query when it contains one statement without a terminator', () => {
  const query = 'SELECT id FROM users WHERE active = 1';

  assert.equal(getRunnableQuery(query, 12, 12), query);
});
