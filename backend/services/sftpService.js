const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const SftpClient = require('ssh2-sftp-client');
const { decryptSecret, isEncrypted } = require('../utils/connectionSecrets');
const { MAX_RESTORE_SIZE, hashFile, hostKeyMatches, safeBackupFileName } = require('../utils/sftpSecurity');

const restoreDirectory = path.join(__dirname, '../uploads/sftp-restore');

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

module.exports = { downloadBackup, listBackups, testDestination, uploadBackup };
