import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findText,
  formatSqlQuery,
  replaceAllLiteral,
} from './queryEditorTools.js';
import {
  indentQuerySelection,
  insertNewlineWithIndent,
  insertPastedText,
} from './queryEditorText.js';

test('SQL formatting preserves whitespace inside string literals', () => {
  const formatted = formatSqlQuery("select 'A  B' as value from inventory where id=1", 'postgresql');

  assert.match(formatted, /'A  B'/);
  assert.match(formatted, /\nFROM\n/);
});

test('SQL formatting refuses stored routine bodies it cannot safely beautify', () => {
  assert.throws(
    () => formatSqlQuery('-- routine\nCREATE FUNCTION stock_count() RETURNS integer AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;', 'postgresql'),
    /query was left unchanged/i
  );
});

test('find and replace uses literal text and supports case-insensitive matches', () => {
  const query = 'SELECT * FROM stock WHERE code = "SE.*";';

  assert.equal(findText(query, 'stock', 0), query.indexOf('stock'));
  assert.deepEqual(replaceAllLiteral(query, 'se.*', 'ABC'), {
    text: 'SELECT * FROM stock WHERE code = "ABC";',
    count: 1,
  });
});

test('indent and outdent preserve the selected SQL lines and selection range', () => {
  const query = 'SELECT 1;\nFROM stock;\nWHERE active = 1;';
  const indented = indentQuerySelection(query, 0, query.length);
  const outdented = indentQuerySelection(
    indented.text,
    indented.selectionStart,
    indented.selectionEnd,
    '  ',
    true
  );

  assert.equal(indented.text, '  SELECT 1;\n  FROM stock;\n  WHERE active = 1;');
  assert.equal(outdented.text, query);
});

test('Enter and paste retain indentation and pasted line breaks', () => {
  assert.deepEqual(insertNewlineWithIndent('BEGIN', 5), {
    text: 'BEGIN\n  ',
    selectionStart: 8,
    selectionEnd: 8,
  });
  assert.deepEqual(insertPastedText('SELECT 1;', 9, 9, '\r\nFROM stock;'), {
    text: 'SELECT 1;\nFROM stock;',
    selectionStart: 21,
    selectionEnd: 21,
  });
});
