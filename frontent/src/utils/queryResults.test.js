import assert from 'node:assert/strict';
import test from 'node:test';
import { createIndentKeyHandler } from './queryResults.js';

test('does not apply indentation after autocomplete has handled Enter', () => {
  const textarea = { value: 'SE', selectionStart: 2, selectionEnd: 2 };
  let updatedValue = null;
  const event = {
    defaultPrevented: true,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    key: 'Enter',
    shiftKey: false,
    preventDefault() {
      throw new Error('A handled key must not be prevented twice.');
    },
  };

  assert.equal(createIndentKeyHandler(event, textarea, (value) => { updatedValue = value; }), false);
  assert.equal(updatedValue, null);
  assert.equal(textarea.value, 'SE');
});
