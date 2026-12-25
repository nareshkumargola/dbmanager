const test = require('node:test');
const assert = require('node:assert/strict');
const backupRoutes = require('../routes/backupRoutes');
const sftpRoutes = require('../routes/sftpRoutes');
const { adminOnly } = require('../middlewares/authMiddleware');
const { resolveUnderRoot, validateRemoteName } = require('../utils/sftpRemotePath');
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

test('confines remote file paths to the configured root and validates single path segments', () => {
  assert.equal(resolveUnderRoot('/backups/dbmanager', '/backups/dbmanager/monthly'), '/backups/dbmanager/monthly');
  assert.equal(resolveUnderRoot('/backups/dbmanager', 'monthly'), '/backups/dbmanager/monthly');
  assert.throws(() => resolveUnderRoot('/backups/dbmanager', '/etc'));
  assert.throws(() => resolveUnderRoot('/backups/dbmanager', '../private'));
  assert.throws(() => resolveUnderRoot('/backups/dbmanager', '/backups/dbmanager/../../private'));
  assert.equal(validateRemoteName('quarterly backup.sql'), 'quarterly backup.sql');
  assert.throws(() => validateRemoteName('../backup.sql'));
  assert.throws(() => validateRemoteName('folder/backup.sql'));
});

test('SFTP connection management and file operations are admin-only', () => {
  const handlersFor = (router, method, routePath) => {
    const layer = router.stack.find(item => item.route?.path === routePath && item.route.methods[method]);
    return layer?.route.stack.map(item => item.handle) || [];
  };

  assert.ok(handlersFor(backupRoutes, 'post', '/sftp-restore').includes(adminOnly));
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
  for (const [method, routePath] of [
    ['get', '/connections'],
    ['post', '/connections/test'],
    ['post', '/connections'],
    ['put', '/connections/:id'],
    ['patch', '/connections/:id/status'],
    ['delete', '/connections/:id'],
    ['post', '/connections/:id/test'],
    ['get', '/connections/:id/files'],
    ['post', '/connections/:id/files/folders'],
    ['post', '/connections/:id/files/rename'],
    ['delete', '/connections/:id/files'],
    ['post', '/connections/:id/files/upload'],
    ['get', '/connections/:id/files/download'],
    ['get', '/connections/:id/transfers'],
  ]) {
    assert.ok(handlersFor(sftpRoutes, method, routePath).includes(adminOnly), `${method.toUpperCase()} ${routePath} requires admin`);
  }
});
