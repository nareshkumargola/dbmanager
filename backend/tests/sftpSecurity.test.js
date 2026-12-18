const test = require('node:test');
const assert = require('node:assert/strict');
const backupRoutes = require('../routes/backupRoutes');
const sftpRoutes = require('../routes/sftpRoutes');
const { adminOnly } = require('../middlewares/authMiddleware');
const {
  normalizeFingerprint,
  hostKeyMatches,
  safeBackupFileName,
  validateDestinationInput,
} = require('../utils/sftpSecurity');

const validDestination = {
  name: 'nightly',
  host: 'sftp.example.com',
  port: '22',
  username: 'backup-user',
  authType: 'privateKey',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nexample\n-----END OPENSSH PRIVATE KEY-----',
  hostKeySha256: `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}`,
  remoteDirectory: '/backups/dbmanager',
};

test('normalizes SSH SHA-256 fingerprints to lowercase hex', () => {
  const expected = Buffer.alloc(32, 7).toString('hex');
  assert.equal(normalizeFingerprint(validDestination.hostKeySha256), expected);
  assert.equal(normalizeFingerprint(expected.toUpperCase()), expected);
  assert.throws(() => normalizeFingerprint('unverified'));
  assert.equal(hostKeyMatches(expected, expected), true);
  assert.equal(hostKeyMatches(Buffer.alloc(32, 8).toString('hex'), expected), false);
  assert.equal(hostKeyMatches('not-a-fingerprint', expected), false);
});

test('validates SFTP destination fields and rejects unsafe remote paths', () => {
  const result = validateDestinationInput(validDestination);
  assert.equal(result.port, 22);
  assert.equal(result.remoteDirectory, '/backups/dbmanager');
  assert.throws(() => validateDestinationInput({ ...validDestination, remoteDirectory: '/backups/../private' }));
  assert.throws(() => validateDestinationInput({ ...validDestination, remoteDirectory: 'relative/path' }));
  assert.throws(() => validateDestinationInput({ ...validDestination, remoteDirectory: '/' }));
  assert.throws(() => validateDestinationInput({ ...validDestination, port: 70000 }));
  assert.throws(() => validateDestinationInput({ ...validDestination, privateKey: '' }));
});

test('accepts only safe SQL/JSON backup filenames', () => {
  assert.equal(safeBackupFileName('snapshot-01.sql'), 'snapshot-01.sql');
  assert.throws(() => safeBackupFileName('../snapshot.sql'));
  assert.throws(() => safeBackupFileName('..\\snapshot.sql'));
  assert.throws(() => safeBackupFileName('snapshot.exe'));
});

test('SFTP configuration and all restore endpoints are admin-only', () => {
  const handlersFor = (router, method, routePath) => {
    const layer = router.stack.find(item => item.route?.path === routePath && item.route.methods[method]);
    return layer?.route.stack.map(item => item.handle) || [];
  };

  assert.ok(handlersFor(backupRoutes, 'post', '/restore').includes(adminOnly));
  assert.ok(handlersFor(backupRoutes, 'post', '/sftp-restore').includes(adminOnly));
  assert.ok(handlersFor(backupRoutes, 'get', '/info').includes(adminOnly));
  assert.ok(handlersFor(backupRoutes, 'get', '/download').includes(adminOnly));
  for (const [method, routePath] of [
    ['post', '/destinations/test'],
    ['post', '/destinations'],
    ['put', '/destinations/:id'],
    ['patch', '/destinations/:id/status'],
    ['post', '/destinations/:id/test'],
    ['get', '/backups'],
  ]) {
    assert.ok(handlersFor(sftpRoutes, method, routePath).includes(adminOnly), `${method.toUpperCase()} ${routePath} requires admin`);
  }
});
