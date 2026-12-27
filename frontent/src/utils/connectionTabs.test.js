import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getConnectionId,
  getConnectionTabInstance,
  updateConnectionTab,
  withConnectionTabInstance,
} from './connectionTabs.js';

test('connection tabs recognize dashboard and nested connection routes', () => {
  assert.equal(getConnectionId('/connections'), null);
  assert.equal(getConnectionId('/connections/abc123'), 'abc123');
  assert.equal(getConnectionId('/connections/abc123/db/Inventory%20DB'), 'abc123');
});

test('updating a connection tab remembers its route without changing tab order', () => {
  const tabs = [
    { id: 'one', to: '/connections/one', instanceId: 'one-1', tabNumber: 1 },
    { id: 'two', to: '/connections/two', instanceId: 'two-1', tabNumber: 1 },
  ];

  assert.deepEqual(updateConnectionTab(tabs, 'one', '/connections/one/db/main'), [
    { id: 'one', to: '/connections/one/db/main', instanceId: 'one-1', tabNumber: 1 },
    { id: 'two', to: '/connections/two', instanceId: 'two-1', tabNumber: 1 },
  ]);
  assert.deepEqual(updateConnectionTab(tabs, 'three', '/connections/three'), [
    ...tabs,
    { id: 'three', to: '/connections/three', instanceId: 'three-tab-1', tabNumber: 1 },
  ]);
});

test('same connection can have separate tab instances', () => {
  const tabs = [
    { id: 'one', to: '/connections/one', instanceId: 'one-1', tabNumber: 1 },
  ];

  assert.deepEqual(
    updateConnectionTab(tabs, 'one', '/connections/one/db/main', 'one-2'),
    [
      tabs[0],
      { id: 'one', to: '/connections/one/db/main', instanceId: 'one-2', tabNumber: 2 },
    ],
  );
});

test('connection tab instance is read from and added to routes', () => {
  assert.equal(getConnectionTabInstance('?dmsTab=tab-123'), 'tab-123');
  assert.match(withConnectionTabInstance('/connections/one'), /[?&]dmsTab=/);
  assert.match(withConnectionTabInstance('/connections/one?view=all'), /[?&]dmsTab=/);
});
