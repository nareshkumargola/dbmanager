const mongoose = require('mongoose');
const { encryptSecret, decryptSecret } = require('../utils/connectionSecrets');
const { validateDestinationInput } = require('../utils/sftpSecurity');
const { resolveUnderRoot, validateRemoteName } = require('../utils/sftpRemotePath');
const Connection = require('../models/connectionModel');
const SftpDestination = require('../models/sftpDestinationModel');
const SftpConnection = require('../models/sftpConnectionModel');
const SftpTransfer = require('../models/sftpTransferModel');
const {
  createRemoteDirectory,
  deleteRemoteEntry,
  downloadRemoteFile,
  listRemoteDirectory,
  renameRemoteEntry,
  testDestination,
  uploadRemoteFile,
} = require('../services/sftpService');

const credentialFields = '+passwordEncrypted +privateKeyEncrypted +passphraseEncrypted';

const publicConnection = (connection) => ({
  id: String(connection._id),
  name: connection.name,
  description: connection.description,
  host: connection.host,
  port: connection.port,
  username: connection.username,
  authType: connection.authType,
  hostKeySha256: connection.hostKeySha256,
  remoteDirectory: connection.remoteDirectory,
  databaseConnectionIds: (connection.databaseConnectionIds || []).map(String),
  isActive: connection.isActive,
  lastTestAt: connection.lastTestAt,
  lastTestStatus: connection.lastTestStatus,
  lastConnectedAt: connection.lastConnectedAt,
  createdAt: connection.createdAt,
  updatedAt: connection.updatedAt,
});

const normalizeDatabaseConnectionIds = async (value) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 50) {
    throw new Error('Choose no more than 50 database connections to map.');
  }
  const ids = [...new Set(value.map(String))];
  if (ids.some(id => !mongoose.Types.ObjectId.isValid(id))) {
    throw new Error('One or more database connection IDs are invalid.');
  }
  if (ids.length) {
    const count = await Connection.countDocuments({ _id: { $in: ids } });
    if (count !== ids.length) throw new Error('One or more database connections were not found.');
  }
  return ids;
};

const validateInput = async (input, existing = null) => {
  const currentPassword = existing?.passwordEncrypted ? decryptSecret(existing.passwordEncrypted) : '';
  const currentPrivateKey = existing?.privateKeyEncrypted ? decryptSecret(existing.privateKeyEncrypted) : '';
  const currentPassphrase = existing?.passphraseEncrypted ? decryptSecret(existing.passphraseEncrypted) : '';
  const authType = input.authType || existing?.authType;
  const normalized = validateDestinationInput({
    name: input.name === undefined ? existing?.name : input.name,
    host: input.host === undefined ? existing?.host : input.host,
    port: input.port === undefined ? existing?.port : input.port,
    username: input.username === undefined ? existing?.username : input.username,
    authType,
    password: input.password || (authType === 'password' ? currentPassword : ''),
    privateKey: input.privateKey || (authType === 'privateKey' ? currentPrivateKey : ''),
    passphrase: input.passphrase || currentPassphrase,
    hostKeySha256: input.hostKeySha256 === undefined ? existing?.hostKeySha256 : input.hostKeySha256,
    remoteDirectory: input.remoteDirectory === undefined ? existing?.remoteDirectory : input.remoteDirectory,
  });
  const description = String(input.description === undefined ? existing?.description || '' : input.description).trim();
  if (description.length > 240) throw new Error('Description cannot exceed 240 characters.');
  return {
    ...normalized,
    description,
    databaseConnectionIds: await normalizeDatabaseConnectionIds(
      input.databaseConnectionIds === undefined ? existing?.databaseConnectionIds || [] : input.databaseConnectionIds,
    ),
  };
};

const secretFields = (normalized) => ({
  passwordEncrypted: normalized.authType === 'password' ? encryptSecret(normalized.password) : null,
  privateKeyEncrypted: normalized.authType === 'privateKey' ? encryptSecret(normalized.privateKey) : null,
  passphraseEncrypted: normalized.authType === 'privateKey' && normalized.passphrase
    ? encryptSecret(normalized.passphrase)
    : null,
});

const findConnection = async (id, { credentials = false, activeOnly = true } = {}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const filter = { _id: id, deletedAt: null };
  if (activeOnly) filter.isActive = true;
  const query = SftpConnection.findOne(filter);
  if (credentials) query.select(credentialFields);
  return query;
};

const responseError = (res, err, fallback, status = 400) => {
  if (err.code === 'SFTP_FILE_EXISTS') return res.status(409).json({ message: err.message, code: err.code });
  return res.status(status).json({ message: err.message || fallback });
};

const startTransfer = (connection, req, operation, fileName) => SftpTransfer.create({
  sftpConnectionId: connection._id,
  destinationName: connection.name,
  actorId: req.user.id,
  operation,
  fileName,
  status: 'running',
});

const finishTransfer = async (transfer, status, bytes = 0) => {
  transfer.status = status;
  transfer.bytes = bytes;
  transfer.finishedAt = new Date();
  transfer.durationMs = Math.max(0, transfer.finishedAt.getTime() - transfer.createdAt.getTime());
  transfer.errorCode = status === 'failed' ? 'SFTP_FILE_TRANSFER_FAILED' : null;
  await transfer.save();
};

const migrateLegacyDestinations = async () => {
  const legacyDestinations = await SftpDestination.find({ sftpConnectionId: null })
    .select('+passwordEncrypted +privateKeyEncrypted +passphraseEncrypted')
    .lean();
  for (const legacy of legacyDestinations) {
    let standalone = await SftpConnection.findOne({ legacyDestinationId: legacy._id });
    if (!standalone) {
      try {
        standalone = await SftpConnection.create({
          name: legacy.name,
          host: legacy.host,
          port: legacy.port,
          username: legacy.username,
          authType: legacy.authType,
          passwordEncrypted: legacy.passwordEncrypted,
          privateKeyEncrypted: legacy.privateKeyEncrypted,
          passphraseEncrypted: legacy.passphraseEncrypted,
          hostKeySha256: legacy.hostKeySha256,
          remoteDirectory: legacy.remoteDirectory,
          databaseConnectionIds: [legacy.connectionId],
          isActive: legacy.isActive,
          legacyDestinationId: legacy._id,
          createdBy: legacy.createdBy,
        });
      } catch (err) {
        if (err.code !== 11000) throw err;
        standalone = await SftpConnection.findOne({ legacyDestinationId: legacy._id });
      }
    }
    if (standalone) {
      await SftpDestination.updateOne(
        { _id: legacy._id, sftpConnectionId: null },
        { $set: { sftpConnectionId: standalone._id } },
      );
    }
  }
};

exports.listConnections = async (req, res) => {
  try {
    await migrateLegacyDestinations();
    const connections = await SftpConnection.find({ deletedAt: null })
      .sort({ createdAt: -1 })
      .lean();
    const transferLinks = connections.flatMap(item => [
      { sftpConnectionId: item._id, connectionKey: String(item._id) },
      ...(item.legacyDestinationId
        ? [{ destinationId: item.legacyDestinationId, connectionKey: String(item._id) }]
        : []),
    ]);
    const transferCounts = new Map(connections.map(item => [String(item._id), 0]));
    if (transferLinks.length) {
      const transfers = await SftpTransfer.find({
        $or: transferLinks.map(({ connectionKey, ...filter }) => filter),
      }).select('sftpConnectionId destinationId').lean();
      for (const transfer of transfers) {
        const key = transfer.sftpConnectionId
          ? String(transfer.sftpConnectionId)
          : String(connections.find(item => String(item.legacyDestinationId) === String(transfer.destinationId))?._id || '');
        if (key && transferCounts.has(key)) transferCounts.set(key, transferCounts.get(key) + 1);
      }
    }
    res.status(200).json({
      success: true,
      connections: connections.map(connection => ({
        ...publicConnection(connection),
        transferCount: transferCounts.get(String(connection._id)) || 0,
      })),
    });
  } catch (err) {
    console.error('Could not load SFTP connections:', err.message);
    res.status(500).json({ message: 'Could not load SFTP connections.' });
  }
};

exports.testNewConnection = async (req, res) => {
  try {
    const normalized = await validateInput(req.body);
    const candidate = {
      ...normalized,
      ...secretFields(normalized),
    };
    await testDestination(candidate);
    res.status(200).json({ success: true, message: 'SFTP connection and SSH host-key verification succeeded.' });
  } catch (err) {
    console.error('SFTP connection test failed:', err.message);
    responseError(res, err, 'SFTP connection test failed.');
  }
};

exports.createConnection = async (req, res) => {
  try {
    const normalized = await validateInput(req.body);
    const connectionData = {
      name: normalized.name,
      description: normalized.description,
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      authType: normalized.authType,
      hostKeySha256: normalized.hostKeySha256,
      remoteDirectory: normalized.remoteDirectory,
      databaseConnectionIds: normalized.databaseConnectionIds,
      ...secretFields(normalized),
      createdBy: req.user.id,
    };
    await testDestination(connectionData);
    connectionData.lastTestAt = new Date();
    connectionData.lastTestStatus = 'success';
    connectionData.lastConnectedAt = connectionData.lastTestAt;
    const connection = await SftpConnection.create(connectionData);
    res.status(201).json({
      success: true,
      message: 'SFTP connection saved and verified.',
      connection: publicConnection(connection),
    });
  } catch (err) {
    console.error('SFTP connection creation failed:', err.message);
    responseError(res, err, 'Could not save the SFTP connection.');
  }
};

exports.updateConnection = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { credentials: true, activeOnly: false });
    if (!connection) return res.status(404).json({ message: 'SFTP connection not found.' });
    const normalized = await validateInput(req.body, connection);
    const updated = {
      name: normalized.name,
      description: normalized.description,
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      authType: normalized.authType,
      hostKeySha256: normalized.hostKeySha256,
      remoteDirectory: normalized.remoteDirectory,
      databaseConnectionIds: normalized.databaseConnectionIds,
      ...secretFields(normalized),
    };
    await testDestination({ ...updated, _id: connection._id });
    Object.assign(connection, {
      ...updated,
      lastTestAt: new Date(),
      lastTestStatus: 'success',
      lastConnectedAt: new Date(),
    });
    await connection.save();
    res.status(200).json({
      success: true,
      message: 'SFTP connection updated and verified.',
      connection: publicConnection(connection),
    });
  } catch (err) {
    console.error('SFTP connection update failed:', err.message);
    responseError(res, err, 'Could not update the SFTP connection.');
  }
};

exports.setConnectionStatus = async (req, res) => {
  try {
    if (typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ message: 'isActive must be true or false.' });
    }
    const connection = await findConnection(req.params.id, { activeOnly: false });
    if (!connection) return res.status(404).json({ message: 'SFTP connection not found.' });
    connection.isActive = req.body.isActive;
    await connection.save();
    res.status(200).json({ success: true, connection: publicConnection(connection) });
  } catch (err) {
    responseError(res, err, 'Could not update the SFTP connection status.');
  }
};

exports.deleteConnection = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { activeOnly: false });
    if (!connection) return res.status(404).json({ message: 'SFTP connection not found.' });
    connection.isActive = false;
    connection.deletedAt = new Date();
    await connection.save();
    res.status(200).json({ success: true, message: 'SFTP connection deleted.' });
  } catch (err) {
    responseError(res, err, 'Could not delete the SFTP connection.');
  }
};

exports.testSavedConnection = async (req, res) => {
  const connection = await findConnection(req.params.id, { credentials: true, activeOnly: false });
  if (!connection) return res.status(404).json({ message: 'SFTP connection not found.' });
  try {
    await testDestination(connection);
    connection.lastTestAt = new Date();
    connection.lastTestStatus = 'success';
    connection.lastConnectedAt = connection.lastTestAt;
    await connection.save();
    res.status(200).json({ success: true, message: 'SFTP connection test succeeded.' });
  } catch (err) {
    connection.lastTestAt = new Date();
    connection.lastTestStatus = 'failed';
    await connection.save();
    console.error('Saved SFTP connection test failed:', err.message);
    responseError(res, err, 'SFTP connection test failed.', 502);
  }
};

exports.listFiles = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    const result = await listRemoteDirectory(connection, req.query.path || '');
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('Could not list SFTP directory:', err.message);
    responseError(res, err, 'Could not list the remote directory.', 502);
  }
};

exports.createFolder = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    const parentPath = resolveUnderRoot(connection.remoteDirectory, req.body.path || '');
    const name = validateRemoteName(req.body.name);
    const remotePath = await createRemoteDirectory(connection, `${parentPath}/${name}`);
    res.status(201).json({ success: true, message: 'Remote folder created.', path: remotePath });
  } catch (err) {
    console.error('Could not create SFTP folder:', err.message);
    responseError(res, err, 'Could not create the remote folder.', 502);
  }
};

exports.renameFile = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    const remotePath = await renameRemoteEntry(connection, req.body.path, req.body.name);
    res.status(200).json({ success: true, message: 'Remote item renamed.', path: remotePath });
  } catch (err) {
    console.error('Could not rename SFTP item:', err.message);
    responseError(res, err, 'Could not rename the remote item.', 502);
  }
};

exports.deleteFile = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    await deleteRemoteEntry(connection, req.query.path);
    res.status(200).json({ success: true, message: 'Remote item deleted.' });
  } catch (err) {
    console.error('Could not delete SFTP item:', err.message);
    responseError(res, err, 'Could not delete the remote item.', 502);
  }
};

exports.uploadFile = async (req, res) => {
  let transfer;
  try {
    if (!req.file) return res.status(400).json({ message: 'Choose a file to upload.' });
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    const directory = resolveUnderRoot(connection.remoteDirectory, req.body.path || '');
    const name = validateRemoteName(req.file.originalname);
    transfer = await startTransfer(connection, req, 'upload', name);
    const result = await uploadRemoteFile(connection, `${directory}/${name}`, req.file.buffer, req.body.overwrite === 'true');
    await finishTransfer(transfer, 'success', result.bytes);
    res.status(201).json({ success: true, message: 'File uploaded.', transfer: result });
  } catch (err) {
    if (transfer) await finishTransfer(transfer, 'failed');
    console.error('SFTP upload failed:', err.message);
    responseError(res, err, 'Could not upload the file.', err.code === 'SFTP_FILE_EXISTS' ? 409 : 502);
  }
};

exports.downloadFile = async (req, res) => {
  let transfer;
  try {
    const connection = await findConnection(req.params.id, { credentials: true });
    if (!connection) return res.status(404).json({ message: 'Active SFTP connection not found.' });
    const requestedPath = String(req.query.path || '');
    const remotePath = resolveUnderRoot(connection.remoteDirectory, requestedPath);
    const name = validateRemoteName(remotePath.split('/').pop());
    transfer = await startTransfer(connection, req, 'download', name);
    const result = await downloadRemoteFile(connection, remotePath);
    await finishTransfer(transfer, 'success', result.bytes);
    res.attachment(result.fileName).send(result.buffer);
  } catch (err) {
    if (transfer) await finishTransfer(transfer, 'failed');
    console.error('SFTP download failed:', err.message);
    if (!res.headersSent) responseError(res, err, 'Could not download the file.', 502);
  }
};

exports.listTransfers = async (req, res) => {
  try {
    const connection = await findConnection(req.params.id, { activeOnly: false });
    if (!connection) return res.status(404).json({ message: 'SFTP connection not found.' });
    const filter = { sftpConnectionId: connection._id };
    const transferFilter = connection.legacyDestinationId
      ? { $or: [filter, { destinationId: connection.legacyDestinationId }] }
      : filter;
    if (['upload', 'download', 'restore'].includes(req.query.operation)) filter.operation = req.query.operation;
    if (['running', 'success', 'failed'].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.search) {
      const search = String(req.query.search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.fileName = { $regex: search, $options: 'i' };
    }
    const [transfers, total] = await Promise.all([
      SftpTransfer.find(transferFilter)
        .sort({ createdAt: -1 })
        .limit(100)
        .select('operation fileName bytes durationMs status errorCode createdAt finishedAt'),
      SftpTransfer.countDocuments(transferFilter),
    ]);
    res.status(200).json({ success: true, transfers, total });
  } catch (err) {
    console.error('Could not load SFTP transfer history:', err.message);
    res.status(500).json({ message: 'Could not load SFTP transfer history.' });
  }
};

exports.fileUploadMiddleware = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

module.exports = exports;
