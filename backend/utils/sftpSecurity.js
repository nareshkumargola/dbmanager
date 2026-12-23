const crypto = require('crypto');
const net = require('net');
const path = require('path');

const MAX_CREDENTIAL_LENGTH = 16 * 1024;
const MAX_RESTORE_SIZE = 50 * 1024 * 1024;

const hostKeyMatches = (actualFingerprint, expectedFingerprint) => {
  const actualText = String(actualFingerprint);
  const expectedText = String(expectedFingerprint);
  if (!/^[a-f0-9]{64}$/i.test(actualText) || !/^[a-f0-9]{64}$/i.test(expectedText)) return false;
  const actual = Buffer.from(actualText, 'hex');
  const expected = Buffer.from(expectedText, 'hex');
  return actual.length === 32 && expected.length === 32 && crypto.timingSafeEqual(actual, expected);
};

const normalizeFingerprint = (value) => {
  const fingerprint = String(value || '').trim().replace(/^SHA256:/i, '');
  if (/^[a-f0-9]{64}$/i.test(fingerprint)) return fingerprint.toLowerCase();
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(fingerprint)) {
    throw new Error('Provide the SFTP server SHA-256 host-key fingerprint.');
  }
  const bytes = Buffer.from(fingerprint, 'base64');
  if (bytes.length !== 32) throw new Error('The SFTP host-key fingerprint is invalid.');
  return bytes.toString('hex');
};

const validateHost = (value) => {
  const rawHost = String(value || '').trim();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']')
    ? rawHost.slice(1, -1)
    : rawHost;
  const validDnsName = host.length <= 253
    && host.split('.').every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
  if (!host || /[\s/@\\?#]/.test(host) || (!net.isIP(host) && !validDnsName)) {
    throw new Error('Enter a valid SFTP host name or IP address.');
  }
  return host;
};

const validateRemoteDirectory = (value) => {
  const directory = String(value || '').trim();
  if (!directory.startsWith('/') || directory.length > 512 || directory.includes('\\')) {
    throw new Error('Remote directory must be an absolute SFTP path.');
  }
  const segments = directory.split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('Remote directory cannot contain dot path segments.');
  }
  return directory.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
};

const validateDestinationInput = (input, { requireSecret = true } = {}) => {
  const name = String(input.name || '').trim();
  const username = String(input.username || '').trim();
  const authType = input.authType;
  const host = validateHost(input.host);
  const port = input.port === undefined || input.port === '' ? 22 : Number(input.port);
  const remoteDirectory = validateRemoteDirectory(input.remoteDirectory || '/backups');
  const hostKeySha256 = normalizeFingerprint(input.hostKeySha256);

  if (!name || name.length > 80) throw new Error('Destination name must be between 1 and 80 characters.');
  if (!username || username.length > 128) throw new Error('Enter a valid SFTP username.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SFTP port must be between 1 and 65535.');
  if (!['password', 'privateKey'].includes(authType)) throw new Error('Select password or SSH private-key authentication.');
  if (remoteDirectory === '/') throw new Error('Use a dedicated remote backup directory, not the server root.');

  const password = typeof input.password === 'string' ? input.password : '';
  const privateKey = typeof input.privateKey === 'string' ? input.privateKey : '';
  const passphrase = typeof input.passphrase === 'string' ? input.passphrase : '';
  const credential = authType === 'password' ? password : privateKey;
  if (requireSecret && !credential) throw new Error('The selected SFTP authentication credential is required.');
  if (credential.length > MAX_CREDENTIAL_LENGTH || passphrase.length > MAX_CREDENTIAL_LENGTH) {
    throw new Error('SFTP credentials exceed the allowed size.');
  }

  return {
    name,
    host,
    port,
    username,
    authType,
    password,
    privateKey,
    passphrase,
    hostKeySha256,
    remoteDirectory,
  };
};

const safeBackupFileName = (fileName) => {
  const base = path.basename(String(fileName || ''));
  if (!base || base !== fileName || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(base)) {
    throw new Error('The remote backup filename is invalid.');
  }
  const extension = path.extname(base).toLowerCase();
  if (extension !== '.sql' && extension !== '.json') {
    throw new Error('Only SQL and JSON backup files are supported.');
  }
  return base;
};

const hashFile = async (filePath) => {
  const hash = crypto.createHash('sha256');
  const stream = require('fs').createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
};

module.exports = {
  MAX_RESTORE_SIZE,
  hashFile,
  hostKeyMatches,
  normalizeFingerprint,
  safeBackupFileName,
  validateDestinationInput,
};
