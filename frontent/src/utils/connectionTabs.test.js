import assert from 'node:assert/strict';
import test from 'node:test';
import { getConnectionId, updateConnectionTab } from './connectionTabs.js';

test('connection tabs recognize dashboard and nested connection routes', () => {
  assert.equal(getConnectionId('/connections'), null);
  assert.equal(getConnectionId('/connections/abc123'), 'abc123');
  assert.equal(getConnectionId('/connections/abc123/db/Inventory%20DB'), 'abc123');
});

test('updating a connection tab remembers its route without changing tab order', () => {
  const tabs = [
    { id: 'one', to: '/connections/one' },
    { id: 'two', to: '/connections/two' },
  ];

  assert.deepEqual(updateConnectionTab(tabs, 'one', '/connections/one/db/main'), [
    { id: 'one', to: '/connections/one/db/main' },
    { id: 'two', to: '/connections/two' },
  ]);
  assert.deepEqual(updateConnectionTab(tabs, 'three', '/connections/three'), [
    ...tabs,
    { id: 'three', to: '/connections/three' },
  ]);
});
