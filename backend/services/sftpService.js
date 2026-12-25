const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const SftpClient = require('ssh2-sftp-client');
const { decryptSecret, isEncrypted } = require('../utils/connectionSecrets');
const { MAX_RESTORE_SIZE, hashFile, hostKeyMatches, safeBackupFileName } = require('../utils/sftpSecurity');
const { resolveUnderRoot, validateRemoteName } = require('../utils/sftpRemotePath');

const restoreDirectory = path.join(__dirname, '../uploads/sftp-restore');
const MAX_REMOTE_FILE_SIZE = 50 * 1024 * 1024;

const readSecret = (value) => {
  if (!value) return '';
  if (!isEncrypted(value)) throw new Error('Stored SFTP credentials are not encrypted.');
  return decryptSecret(value);
};

const connectOptions = (destination) => {
  const options = {
    host: destination.host,
    port: destination.port,
    username: destination.username,
    hostHash: 'sha256',
    hostVerifier: (fingerprint) => hostKeyMatches(fingerprint, destination.hostKeySha256),
    readyTimeout: 15000,
    keepaliveInterval: 5000,
    keepaliveCountMax: 2,
    agent: false,
    tryKeyboard: false,
  };

  if (destination.authType === 'password') {
    options.password = readSecret(destination.passwordEncrypted);
  } else if (destination.authType === 'privateKey') {
    options.privateKey = readSecret(destination.privateKeyEncrypted);
    const passphrase = readSecret(destination.passphraseEncrypted);
    if (passphrase) options.passphrase = passphrase;
  } else {
    throw new Error('Unsupported SFTP authentication method.');
  }
  return options;
};

const withSftp = async (destination, operation) => {
  const client = new SftpClient();
  let connected = false;
  let operationError;
  try {
    await client.connect(connectOptions(destination));
    connected = true;
    return await operation(client);
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    if (connected) {
      try {
        await client.end();
      } catch (err) {
        if (!operationError) throw err;
        console.warn('SFTP disconnect after failed operation:', err.message);
      }
    }
  }
};

const findRemoteEntry = async (client, parentPath, name) => {
  const entries = await client.list(parentPath);
  return entries.find(entry => entry.name === name);
};

const assertNoSymlinkTraversal = async (client, rootPath, targetPath, allowMissingLeaf = false) => {
  const relative = path.posix.relative(rootPath, targetPath);
  if (!relative) return null;
  if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
    throw new Error('The requested path is outside the configured SFTP root.');
  }

  const segments = relative.split('/').filter(Boolean);
  let parentPath = rootPath;
  let entry = null;
  for (let index = 0; index < segments.length; index += 1) {
    entry = await findRemoteEntry(client, parentPath, segments[index]);
    const isLast = index === segments.length - 1;
    if (!entry && allowMissingLeaf && isLast) return null;
    if (!entry) throw new Error('The requested remote file or folder does not exist.');
    if (entry.type === 'l') throw new Error('Symbolic links cannot be accessed through the file manager.');
    if (!isLast && entry.type !== 'd') throw new Error('A parent path is not a directory.');
    parentPath = path.posix.join(parentPath, segments[index]);
  }
  return entry;
};

const listRemoteDirectory = (connection, requestedPath = '') => withSftp(connection, async (client) => {
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const remotePath = resolveUnderRoot(rootPath, requestedPath);
  const pathEntry = await assertNoSymlinkTraversal(client, rootPath, remotePath);
  if (pathEntry && pathEntry.type !== 'd') throw new Error('The requested path is not a directory.');

  const entries = await client.list(remotePath);
  return {
    path: remotePath,
    parentPath: remotePath === rootPath ? null : path.posix.dirname(remotePath),
    entries: entries
      .filter(entry => entry.name !== '.' && entry.name !== '..')
      .map(entry => ({
        name: entry.name,
        type: entry.type === 'd' ? 'directory' : entry.type === 'l' ? 'link' : 'file',
        size: Number(entry.size) || 0,
        modifiedAt: Number(entry.modifyTime) ? new Date(Number(entry.modifyTime)) : null,
      }))
      .sort((left, right) => {
        if (left.type === 'directory' && right.type !== 'directory') return -1;
        if (left.type !== 'directory' && right.type === 'directory') return 1;
        return left.name.localeCompare(right.name);
      }),
  };
});

const createRemoteDirectory = (connection, requestedPath) => withSftp(connection, async (client) => {
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const remotePath = resolveUnderRoot(rootPath, requestedPath);
  if (remotePath === rootPath) throw new Error('The SFTP root directory already exists.');
  const entry = await assertNoSymlinkTraversal(client, rootPath, remotePath, true);
  if (entry) throw new Error('A file or folder already exists at this path.');
  await client.mkdir(remotePath, false);
  return remotePath;
});

const renameRemoteEntry = (connection, requestedPath, newName) => withSftp(connection, async (client) => {
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const sourcePath = resolveUnderRoot(rootPath, requestedPath);
  if (sourcePath === rootPath) throw new Error('The SFTP root directory cannot be renamed.');
  const source = await assertNoSymlinkTraversal(client, rootPath, sourcePath);
  const safeName = validateRemoteName(newName);
  const targetPath = path.posix.join(path.posix.dirname(sourcePath), safeName);
  const existing = await assertNoSymlinkTraversal(client, rootPath, targetPath, true);
  if (existing) throw new Error('A file or folder already exists with that name.');
  await client.rename(sourcePath, targetPath);
  return targetPath;
});

const deleteRemoteEntry = (connection, requestedPath) => withSftp(connection, async (client) => {
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const remotePath = resolveUnderRoot(rootPath, requestedPath);
  if (remotePath === rootPath) throw new Error('The SFTP root directory cannot be deleted.');
  const entry = await assertNoSymlinkTraversal(client, rootPath, remotePath);
  if (entry.type === 'd') await client.rmdir(remotePath, true);
  else await client.delete(remotePath);
});

const uploadRemoteFile = (connection, requestedPath, buffer, overwrite = false) => withSftp(connection, async (client) => {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_REMOTE_FILE_SIZE) {
    throw new Error('The uploaded file exceeds the 50 MB limit.');
  }
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const remotePath = resolveUnderRoot(rootPath, requestedPath);
  if (remotePath === rootPath) throw new Error('Choose a file name inside the SFTP root directory.');
  const fileName = validateRemoteName(path.posix.basename(remotePath));
  const parentPath = path.posix.dirname(remotePath);
  const parent = await assertNoSymlinkTraversal(client, rootPath, parentPath);
  if (parent && parent.type !== 'd') throw new Error('The upload destination is not a directory.');

  const existing = await assertNoSymlinkTraversal(client, rootPath, remotePath, true);
  if (existing && existing.type !== '-') throw new Error('The upload target is not a regular file.');
  if (existing && !overwrite) {
    const err = new Error('A file with this name already exists.');
    err.code = 'SFTP_FILE_EXISTS';
    throw err;
  }

  const temporaryPath = path.posix.join(parentPath, `.dbmanager-upload-${crypto.randomBytes(12).toString('hex')}`);
  const previousPath = existing
    ? path.posix.join(parentPath, `.dbmanager-previous-${crypto.randomBytes(12).toString('hex')}`)
    : null;
  let previousMoved = false;
  try {
    await client.put(buffer, temporaryPath);
    if (existing) {
      await client.rename(remotePath, previousPath);
      previousMoved = true;
    }
    await client.rename(temporaryPath, remotePath);
    if (previousMoved) await client.delete(previousPath);
  } catch (err) {
    await client.delete(temporaryPath, true).catch(cleanupErr => {
      console.warn('Could not remove temporary SFTP upload:', cleanupErr.message);
    });
    if (previousMoved) {
      await client.rename(previousPath, remotePath).catch(rollbackErr => {
        console.error('Could not restore replaced SFTP file:', rollbackErr.message);
      });
    }
    throw err;
  }
  return { fileName, remotePath, bytes: buffer.length };
});

const downloadRemoteFile = (connection, requestedPath) => withSftp(connection, async (client) => {
  const rootPath = path.posix.normalize(connection.remoteDirectory);
  const remotePath = resolveUnderRoot(rootPath, requestedPath);
  const entry = await assertNoSymlinkTraversal(client, rootPath, remotePath);
  if (entry.type !== '-') throw new Error('Only regular remote files can be downloaded.');
  if (Number(entry.size) > MAX_REMOTE_FILE_SIZE) throw new Error('The remote file exceeds the 50 MB download limit.');

  let totalBytes = 0;
  const chunks = [];
  for await (const chunk of client.createReadStream(remotePath)) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_REMOTE_FILE_SIZE) throw new Error('The remote file exceeds the 50 MB download limit.');
    chunks.push(chunk);
  }
  return { fileName: entry.name, bytes: totalBytes, buffer: Buffer.concat(chunks, totalBytes) };
});

const testDestination = async (destination) => withSftp(destination, async (client) => {
  const testPath = path.posix.join(
    destination.remoteDirectory,
    `.dbmanager-test-${crypto.randomBytes(8).toString('hex')}.tmp`,
  );
  await client.mkdir(destination.remoteDirectory, true);
  try {
    await client.put(Buffer.from('SFTP connection verification'), testPath);
    await client.delete(testPath);
    return true;
  } catch (err) {
    try {
      await client.delete(testPath, true);
    } catch (cleanupErr) {
      console.warn('Could not remove temporary SFTP test file:', cleanupErr.message);
    }
    throw err;
  }
});

const uploadBackup = async (destination, localPath, extension) => {
  const stat = await fs.promises.stat(localPath);
  if (!stat.isFile()) throw new Error('Backup file is not available for SFTP upload.');
  if (!['.sql', '.json'].includes(extension)) throw new Error('Unsupported backup file type.');

  const fileName = `backup_${destination.connectionId}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${extension}`;
  const remotePath = path.posix.join(destination.remoteDirectory, fileName);
  const temporaryPath = `${remotePath}.uploading`;
  const sha256 = await hashFile(localPath);
  let renamed = false;

  try {
    await withSftp(destination, async (client) => {
      await client.mkdir(destination.remoteDirectory, true);
      await client.put(fs.createReadStream(localPath), temporaryPath);
      await client.rename(temporaryPath, remotePath);
      renamed = true;
    });
  } catch (err) {
    if (!renamed) {
      try {
        await withSftp(destination, async (client) => client.delete(temporaryPath, true));
      } catch (cleanupErr) {
        console.warn('Could not remove incomplete SFTP backup upload:', cleanupErr.message);
      }
    }
    throw err;
  }

  return { fileName, remotePath, bytes: stat.size, sha256 };
};

const listBackups = async (destination) => withSftp(destination, async (client) => {
  const entries = await client.list(destination.remoteDirectory);
  return entries
    .filter((entry) => entry.type === '-' && entry.size <= MAX_RESTORE_SIZE
      && ['.sql', '.json'].includes(path.posix.extname(entry.name).toLowerCase()))
    .map((entry) => ({
      name: entry.name,
      size: Number(entry.size) || 0,
      modifiedAt: Number(entry.modifyTime) ? new Date(Number(entry.modifyTime)) : null,
    }))
    .sort((left, right) => (right.modifiedAt?.getTime() || 0) - (left.modifiedAt?.getTime() || 0))
    .slice(0, 100);
});

const downloadBackup = async (destination, fileName) => {
  const safeName = safeBackupFileName(fileName);
  const remotePath = path.posix.join(destination.remoteDirectory, safeName);
  const localDirectory = restoreDirectory;
  await fs.promises.mkdir(localDirectory, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(localDirectory, 0o700);
  const localPath = path.join(localDirectory, `restore_${Date.now()}_${crypto.randomBytes(8).toString('hex')}${path.extname(safeName).toLowerCase()}`);

  try {
    return await withSftp(destination, async (client) => {
      const remoteStat = await client.stat(remotePath);
      if (remoteStat.isDirectory || remoteStat.isSymbolicLink || remoteStat.size > MAX_RESTORE_SIZE) {
        throw new Error('The selected SFTP backup is not a supported regular file or exceeds the restore size limit.');
      }

      let totalBytes = 0;
      const sizeLimiter = new Transform({
        transform(chunk, encoding, callback) {
          totalBytes += chunk.length;
          if (totalBytes > MAX_RESTORE_SIZE) {
            callback(new Error('The selected SFTP backup exceeds the restore size limit.'));
            return;
          }
          callback(null, chunk);
        },
      });

      await pipeline(
        client.createReadStream(remotePath),
        sizeLimiter,
        fs.createWriteStream(localPath, { flags: 'wx', mode: 0o600 }),
      );
      await fs.promises.chmod(localPath, 0o600);
      return { localPath, bytes: totalBytes, fileName: safeName };
    });
  } catch (err) {
    await fs.promises.rm(localPath, { force: true });
    throw err;
  }
};

module.exports = {
  createRemoteDirectory,
  deleteRemoteEntry,
  downloadBackup,
  downloadRemoteFile,
  listBackups,
  listRemoteDirectory,
  renameRemoteEntry,
  testDestination,
  uploadBackup,
  uploadRemoteFile,
};
