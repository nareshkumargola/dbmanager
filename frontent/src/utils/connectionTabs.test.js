import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getConnectionId,
  getConnectionTabId,
  updateConnectionTab,
  withConnectionTabId,
} from './connectionTabs.js';

test('connection tabs recognize dashboard and nested connection routes', () => {
  assert.equal(getConnectionId('/connections'), null);
  assert.equal(getConnectionId('/connections/abc123'), 'abc123');
  assert.equal(getConnectionId('/connections/abc123/db/Inventory%20DB'), 'abc123');
});

test('updating a connection tab remembers its route without changing tab order', () => {
  const tabs = [
    { id: 'one', tabId: 'tab-one', to: '/connections/one?connectionTab=tab-one' },
    { id: 'two', tabId: 'tab-two', to: '/connections/two?connectionTab=tab-two' },
  ];

  assert.deepEqual(updateConnectionTab(tabs, 'one', '/connections/one/db/main?connectionTab=tab-one', 'tab-one'), [
    { id: 'one', tabId: 'tab-one', to: '/connections/one/db/main?connectionTab=tab-one' },
    { id: 'two', tabId: 'tab-two', to: '/connections/two?connectionTab=tab-two' },
  ]);
  assert.deepEqual(updateConnectionTab(tabs, 'three', '/connections/three?connectionTab=tab-three', 'tab-three'), [
    ...tabs,
    { id: 'three', tabId: 'tab-three', to: '/connections/three?connectionTab=tab-three' },
  ]);
});

test('opening the same connection with a different tab id creates another tab', () => {
  const firstTab = { id: 'one', tabId: 'tab-one', to: '/connections/one?connectionTab=tab-one' };
  const tabs = updateConnectionTab([firstTab], 'one', '/connections/one?connectionTab=tab-two', 'tab-two');

  assert.deepEqual(tabs, [
    firstTab,
    { id: 'one', tabId: 'tab-two', to: '/connections/one?connectionTab=tab-two' },
  ]);
});

test('connection tab IDs are added without discarding existing query parameters or hashes', () => {
  const path = withConnectionTabId('/connections/one/monitor?tab=alerts#recent', 'tab-two');

  assert.equal(path, '/connections/one/monitor?tab=alerts&connectionTab=tab-two#recent');
  assert.equal(getConnectionTabId('?tab=alerts&connectionTab=tab-two'), 'tab-two');
});
