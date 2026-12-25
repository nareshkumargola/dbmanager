import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIndentKeyHandler,
  extractSelectedQuery,
  findTextMatches,
  formatPastedSql,
  formatSql,
  isReadOnlyQueryForAnalysis,
  replaceAllQueryText,
} from './queryResults.js';

const pressKey = ({ value, start, end = start, key, shiftKey = false, defaultPrevented = false }) => {
  const textarea = {
    value,
    selectionStart: start,
    selectionEnd: end,
    focus() {},
    setSelectionRange(selectionStart, selectionEnd) {
      this.selectionStart = selectionStart;
      this.selectionEnd = selectionEnd;
    },
  };
  const previousWindow = globalThis.window;
  globalThis.window = { setTimeout: (callback) => callback() };
  let nextValue = value;
  const event = {
    key,
    shiftKey,
    defaultPrevented,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };

  try {
    const handled = createIndentKeyHandler(event, textarea, (updatedValue) => {
      nextValue = updatedValue;
      textarea.value = updatedValue;
    });
    return {
      handled,
      value: nextValue,
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
    };
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
};

test('Tab inserts spaces and Shift+Tab outdents the current line', () => {
  const inserted = pressKey({ value: 'SELECT', start: 3, key: 'Tab' });
  assert.equal(inserted.value, 'SEL  ECT');
  assert.equal(inserted.start, 5);

  const outdented = pressKey({ value: 'SELECT\n  FROM', start: 9, key: 'Tab', shiftKey: true });
  assert.equal(outdented.value, 'SELECT\nFROM');
  assert.equal(outdented.start, 7);
});

test('Tab and Shift+Tab indent and outdent every selected line', () => {
  const original = 'SELECT\n  id,\n  name\nFROM users;';
  const start = original.indexOf('  id');
  const end = original.indexOf('\nFROM');
  const indented = pressKey({ value: original, start, end, key: 'Tab' });

  assert.equal(indented.value, 'SELECT\n    id,\n    name\nFROM users;');

  const outdented = pressKey({
    value: indented.value,
    start: indented.start,
    end: indented.end,
    key: 'Tab',
    shiftKey: true,
  });
  assert.equal(outdented.value, original);
});

test('Enter carries indentation and adjusts it for blocks and closing delimiters', () => {
  const afterBlockOpener = pressKey({ value: 'BEGIN', start: 5, key: 'Enter' });
  assert.equal(afterBlockOpener.value, 'BEGIN\n  ');
  assert.equal(afterBlockOpener.start, 8);

  const beforeClosingDelimiter = pressKey({ value: '  item)', start: 6, key: 'Enter' });
  assert.equal(beforeClosingDelimiter.value, '  item\n)');

  const afterBlockCloser = pressKey({ value: '  END;', start: 7, key: 'Enter' });
  assert.equal(afterBlockCloser.value, '  END;\n');
});

test('an already-handled Enter is not processed again as indentation', () => {
  const result = pressKey({ value: 'SE', start: 2, key: 'Enter', defaultPrevented: true });

  assert.equal(result.handled, false);
  assert.equal(result.value, 'SE');
  assert.equal(result.start, 2);
  assert.equal(result.end, 2);
});

test('single-line SQL paste is formatted while existing multiline SQL is preserved', () => {
  const singleLine = 'SELECT id, name FROM users WHERE active = 1 ORDER BY name;';
  const formatted = formatPastedSql(singleLine);
  assert.notEqual(formatted, singleLine);
  assert.match(formatted, /\n/);
  assert.match(formatted, /FROM\n\s+users/);

  const multiline = 'SELECT id,\n  name\nFROM users;';
  assert.equal(formatPastedSql(multiline), multiline);
  assert.equal(formatPastedSql('SELECT 1;'), 'SELECT\n  1;');
});

test('SQL beautification formats CTEs, joins, CASE expressions, and nested clauses', () => {
  const query = `WITH monthly_sales AS (SELECT customer_id, SUM(amount) AS total FROM sales WHERE created_at >= DATE '2025-01-01' GROUP BY customer_id) SELECT c.name, m.total, CASE WHEN m.total > 1000 THEN 'VIP' ELSE 'REGULAR' END AS tier FROM customers c LEFT JOIN monthly_sales m ON m.customer_id = c.id WHERE c.active = true ORDER BY m.total DESC;`;
  const formatted = formatSql(query, 'postgresql');

  assert.match(formatted, /^WITH\n\s+monthly_sales AS \(/);
  assert.match(formatted, /\n\s+CASE\n\s+WHEN/);
  assert.match(formatted, /\n\s+LEFT JOIN monthly_sales/);
  assert.match(formatted, /\nORDER BY\n/);
});

test('find and replace uses literal matches and supports case-sensitive or insensitive replacement', () => {
  const query = 'SELECT t.a FROM table_a WHERE t.a = 1 OR T.A = 2;';
  assert.deepEqual(findTextMatches(query, 't.a'), [
    { index: 7 },
    { index: 30 },
    { index: 41 },
  ]);
  assert.deepEqual(replaceAllQueryText(query, 't.a', 't.value'), {
    value: 'SELECT t.value FROM table_a WHERE t.value = 1 OR t.value = 2;',
    count: 3,
  });
  assert.deepEqual(replaceAllQueryText(query, 't.a', 't.value', true), {
    value: 'SELECT t.value FROM table_a WHERE t.value = 1 OR T.A = 2;',
    count: 2,
  });
});

test('selected query extraction uses the editor text and only treats non-empty ranges as selections', () => {
  const query = 'SELECT 1;\nSELECT 2;';
  assert.deepEqual(extractSelectedQuery(query, 10, 0), {
    query: 'SELECT 1;',
    isSelection: true,
  });
  assert.deepEqual(extractSelectedQuery(query, 0, 0), {
    query,
    isSelection: false,
  });
  assert.deepEqual(extractSelectedQuery(query, 9, 10), {
    query,
    isSelection: false,
  });
});

test('analysis allows a single read-only SELECT or CTE and rejects mutating or locking statements', () => {
  assert.equal(isReadOnlyQueryForAnalysis("SELECT 'UPDATE' AS note; -- DELETE"), true);
  assert.equal(isReadOnlyQueryForAnalysis('WITH items AS (SELECT $$DELETE$$ AS note) SELECT * FROM items'), true);
  assert.equal(isReadOnlyQueryForAnalysis('WITH removed AS (DELETE FROM items RETURNING *) SELECT * FROM removed'), false);
  assert.equal(isReadOnlyQueryForAnalysis('SELECT * INTO copied_items FROM items'), false);
  assert.equal(isReadOnlyQueryForAnalysis('SELECT * FROM items FOR SHARE'), false);
  assert.equal(isReadOnlyQueryForAnalysis('SELECT 1; DELETE FROM items'), false);
  assert.equal(isReadOnlyQueryForAnalysis('DELETE FROM items'), false);
});
