const crypto = require('crypto');
const fs = require('fs');
const mongoose = require('mongoose');
const path = require('path');
const { encryptSecret, decryptSecret } = require('../utils/connectionSecrets');
const { getBackupConnectionAccess } = require('../utils/backupAccess');
const { hashFile, safeBackupFileName, validateDestinationInput } = require('../utils/sftpSecurity');
const Connection = require('../models/connectionModel');
const SftpDestination = require('../models/sftpDestinationModel');
const SftpConnection = require('../models/sftpConnectionModel');
const SftpTransfer = require('../models/sftpTransferModel');
const { downloadBackup, listBackups, testDestination } = require('../services/sftpService');

const credentialFields = '+passwordEncrypted +privateKeyEncrypted +passphraseEncrypted';

const findDestination = async (id, connectionId, { activeOnly = true } = {}) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  if (connectionId && !mongoose.Types.ObjectId.isValid(connectionId)) return null;
  const filter = { _id: id };
  if (connectionId) filter.connectionId = connectionId;
  if (activeOnly) filter.isActive = true;
  return SftpDestination.findOne(filter).select(credentialFields);
};

const findMappedSftpConnection = async (id, connectionId) => {
  if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(connectionId)) return null;
  return SftpConnection.findOne({
    _id: id,
    databaseConnectionIds: connectionId,
    isActive: true,
    deletedAt: null,
  }).select(credentialFields);
};

const storedDestinationFromInput = (input, connectionId, createdBy) => {
  const normalized = validateDestinationInput(input);
  return {
    name: normalized.name,
    connectionId,
    host: normalized.host,
    port: normalized.port,
    username: normalized.username,
    authType: normalized.authType,
    passwordEncrypted: normalized.authType === 'password' ? encryptSecret(normalized.password) : null,
    privateKeyEncrypted: normalized.authType === 'privateKey' ? encryptSecret(normalized.privateKey) : null,
    passphraseEncrypted: normalized.authType === 'privateKey' && normalized.passphrase
      ? encryptSecret(normalized.passphrase)
      : null,
    hostKeySha256: normalized.hostKeySha256,
    remoteDirectory: normalized.remoteDirectory,
    createdBy,
  };
};

const publicDestination = (destination, isAdmin) => ({
  id: String(destination._id),
  name: destination.name,
  connectionId: String(destination.connectionId),
  isActive: destination.isActive,
  ...(isAdmin ? {
    remoteDirectory: destination.remoteDirectory,
    host: destination.host,
    port: destination.port,
    username: destination.username,
    authType: destination.authType,
    hostKeySha256: destination.hostKeySha256,
  } : {}),
});

const validateConnectionAccess = async (connectionId, user) => {
  const access = await getBackupConnectionAccess(connectionId, user);
  return access.status
    ? { error: access }
    : { connection: access.connection };
};

const auditSftpChange = async (connectionId, userId, action, details) => {
  const { logAuditTrail } = require('../utils/auditLogger');
  await logAuditTrail(connectionId, userId, action, details);
};

exports.listDestinations = async (req, res) => {
  try {
    const { connectionId } = req.query;
    if (!connectionId) return res.status(400).json({ message: 'connectionId is required.' });
    const access = await validateConnectionAccess(connectionId, req.user);
    if (access.error) return res.status(access.error.status).json({ message: access.error.message });

    const destinations = await SftpDestination.find({
      connectionId,
      ...(req.user.role === 'admin' ? {} : { isActive: true }),
    }).sort({ name: 1 });
    res.status(200).json({
      success: true,
      destinations: destinations.map((destination) => publicDestination(destination, req.user.role === 'admin')),
    });
  } catch (err) {
    res.status(500).json({ message: 'Could not load SFTP destinations.' });
  }
};

exports.testNewDestination = async (req, res) => {
  try {
    const { connectionId } = req.body;
    if (!connectionId || !mongoose.Types.ObjectId.isValid(connectionId)) {
      return res.status(400).json({ message: 'A valid connectionId is required.' });
    }
    const normalized = validateDestinationInput(req.body);
    const candidate = {
      ...normalized,
      connectionId,
      passwordEncrypted: normalized.authType === 'password' ? encryptSecret(normalized.password) : null,
      privateKeyEncrypted: normalized.authType === 'privateKey' ? encryptSecret(normalized.privateKey) : null,
      passphraseEncrypted: normalized.authType === 'privateKey' && normalized.passphrase
        ? encryptSecret(normalized.passphrase)
        : null,
    };
    await testDestination(candidate);
    res.status(200).json({ success: true, message: 'SFTP connection and host-key verification succeeded.' });
  } catch (err) {
    console.error('SFTP destination test failed:', err.message);
    res.status(400).json({ message: 'SFTP test failed. Check the credentials, remote directory, network access, and verified host fingerprint.' });
  }
};

exports.createDestination = async (req, res) => {
  try {
    const { connectionId } = req.body;
    if (!connectionId || !mongoose.Types.ObjectId.isValid(connectionId)) {
      return res.status(400).json({ message: 'A valid connectionId is required.' });
    }
    const destinationData = storedDestinationFromInput(req.body, connectionId, req.user.id);
    const connectionExists = await Connection.exists({ _id: connectionId });
    if (!connectionExists) return res.status(404).json({ message: 'Connection not found!' });

    const candidate = { ...destinationData };
    await testDestination(candidate);
    const destination = await SftpDestination.create(destinationData);
    await auditSftpChange(connectionId, req.user.id, 'SFTP_DESTINATION_CREATE', `Created SFTP destination "${destination.name}".`);
    res.status(201).json({
      success: true,
      message: 'SFTP destination created.',
      destination: publicDestination(destination, true),
    });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'An SFTP destination with that name already exists for this connection.' });
    console.error('SFTP destination creation failed:', err.message);
    res.status(400).json({ message: 'Could not create the SFTP destination. Verify the settings and host fingerprint.' });
  }
};

exports.updateDestination = async (req, res) => {
  try {
    const destination = await findDestination(req.params.id, null, { activeOnly: false });
    if (!destination) return res.status(404).json({ message: 'SFTP destination not found.' });

    const authType = req.body.authType || destination.authType;
    const oldPassword = destination.passwordEncrypted ? decryptSecret(destination.passwordEncrypted) : '';
    const oldPrivateKey = destination.privateKeyEncrypted ? decryptSecret(destination.privateKeyEncrypted) : '';
    const oldPassphrase = destination.passphraseEncrypted ? decryptSecret(destination.passphraseEncrypted) : '';
    const normalized = validateDestinationInput({
      name: req.body.name === undefined ? destination.name : req.body.name,
      host: req.body.host === undefined ? destination.host : req.body.host,
      port: req.body.port === undefined ? destination.port : req.body.port,
      username: req.body.username === undefined ? destination.username : req.body.username,
      authType,
      password: req.body.password || (authType === 'password' ? oldPassword : ''),
      privateKey: req.body.privateKey || (authType === 'privateKey' ? oldPrivateKey : ''),
      passphrase: req.body.passphrase ? req.body.passphrase : oldPassphrase,
      hostKeySha256: req.body.hostKeySha256 === undefined ? destination.hostKeySha256 : req.body.hostKeySha256,
      remoteDirectory: req.body.remoteDirectory === undefined ? destination.remoteDirectory : req.body.remoteDirectory,
    });
    const candidate = {
      ...normalized,
      connectionId: destination.connectionId,
      passwordEncrypted: normalized.authType === 'password' ? encryptSecret(normalized.password) : null,
      privateKeyEncrypted: normalized.authType === 'privateKey' ? encryptSecret(normalized.privateKey) : null,
      passphraseEncrypted: normalized.authType === 'privateKey' && normalized.passphrase
        ? encryptSecret(normalized.passphrase)
        : null,
    };
    await testDestination(candidate);

    Object.assign(destination, {
      name: normalized.name,
      host: normalized.host,
      port: normalized.port,
      username: normalized.username,
      authType: normalized.authType,
      passwordEncrypted: candidate.passwordEncrypted,
      privateKeyEncrypted: candidate.privateKeyEncrypted,
      passphraseEncrypted: candidate.passphraseEncrypted,
      hostKeySha256: normalized.hostKeySha256,
      remoteDirectory: normalized.remoteDirectory,
    });
    await destination.save();
    await auditSftpChange(destination.connectionId, req.user.id, 'SFTP_DESTINATION_UPDATE', `Updated SFTP destination "${destination.name}".`);
    res.status(200).json({
      success: true,
      message: 'SFTP destination updated.',
      destination: publicDestination(destination, true),
    });
  } catch (err) {
    console.error('SFTP destination update failed:', err.message);
    res.status(400).json({ message: 'Could not update the SFTP destination. Verify the settings and host fingerprint.' });
  }
};

exports.setDestinationStatus = async (req, res) => {
  try {
    if (typeof req.body.isActive !== 'boolean') {
      return res.status(400).json({ message: 'isActive must be true or false.' });
    }
    const destination = await SftpDestination.findByIdAndUpdate(
      req.params.id,
      { isActive: req.body.isActive },
      { new: true, runValidators: true },
    );
    if (!destination) return res.status(404).json({ message: 'SFTP destination not found.' });
    await auditSftpChange(
      destination.connectionId,
      req.user.id,
      req.body.isActive ? 'SFTP_DESTINATION_ENABLE' : 'SFTP_DESTINATION_DISABLE',
      `${req.body.isActive ? 'Enabled' : 'Disabled'} SFTP destination "${destination.name}".`,
    );
    res.status(200).json({
      success: true,
      destination: publicDestination(destination, true),
    });
  } catch (err) {
    res.status(400).json({ message: 'Could not update the SFTP destination status.' });
  }
};

exports.testSavedDestination = async (req, res) => {
  try {
    const destination = await findDestination(req.params.id, null, { activeOnly: false });
    if (!destination) return res.status(404).json({ message: 'SFTP destination not found.' });
    await testDestination(destination);
    res.status(200).json({ success: true, message: 'SFTP connection and host-key verification succeeded.' });
  } catch (err) {
    console.error('Saved SFTP destination test failed:', err.message);
    res.status(400).json({ message: 'SFTP test failed. Check the destination and verified host fingerprint.' });
  }
};

exports.listRemoteBackups = async (req, res) => {
  try {
    const { connectionId, destinationId, sftpConnectionId } = req.query;
    if (!connectionId || (!destinationId && !sftpConnectionId) || (destinationId && sftpConnectionId)) {
      return res.status(400).json({ message: 'Choose a database connection and one SFTP destination.' });
    }
    const standalone = Boolean(sftpConnectionId);
    const destination = standalone
      ? await findMappedSftpConnection(sftpConnectionId, connectionId)
      : await findDestination(destinationId, connectionId);
    if (!destination) return res.status(404).json({ message: 'Active SFTP destination not found for this connection.' });
    const remoteBackups = await listBackups(destination);
    const verifiedTransfers = await SftpTransfer.find({
      ...(standalone
        ? {
          $or: [
            { sftpConnectionId: destination._id },
            ...(destination.legacyDestinationId ? [{ destinationId: destination.legacyDestinationId }] : []),
          ],
        }
        : { destinationId: destination._id }),
      operation: 'upload',
      status: 'success',
      fileName: { $in: remoteBackups.map((backup) => backup.name) },
    }).select('fileName').lean();
    const verifiedNames = new Set(verifiedTransfers.map((transfer) => transfer.fileName));
    const backups = remoteBackups.filter((backup) => verifiedNames.has(backup.name));
    res.status(200).json({ success: true, backups });
  } catch (err) {
    console.error('Could not list SFTP backups:', err.message);
    res.status(502).json({ message: 'Could not list backup files from the SFTP destination.' });
  }
};

exports.listTransfers = async (req, res) => {
  try {
    const { connectionId } = req.query;
    if (!connectionId) return res.status(400).json({ message: 'connectionId is required.' });
    const access = await validateConnectionAccess(connectionId, req.user);
    if (access.error) return res.status(access.error.status).json({ message: access.error.message });
    const transfers = await SftpTransfer.find({ connectionId })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('destinationName operation fileName targetDatabase bytes status errorCode createdAt finishedAt');
    res.status(200).json({ success: true, transfers });
  } catch (err) {
    res.status(500).json({ message: 'Could not load SFTP transfer history.' });
  }
};

exports.restoreFromSftp = async (req, res) => {
  let downloaded;
  let transfer;
  try {
    const { connectionId, destinationId, sftpConnectionId, fileName, database } = req.body;
    if ((!destinationId && !sftpConnectionId) || (destinationId && sftpConnectionId)) {
      return res.status(400).json({ message: 'Choose exactly one SFTP destination.' });
    }
    if (!mongoose.Types.ObjectId.isValid(connectionId)) {
      return res.status(400).json({ message: 'A valid database connection is required.' });
    }
    if (typeof database !== 'string' || !/^[A-Za-z0-9_-]{1,63}$/.test(database)) {
      return res.status(400).json({ message: 'Enter a valid target database name before restoring.' });
    }
    const standalone = Boolean(sftpConnectionId);
    const destination = standalone
      ? await findMappedSftpConnection(sftpConnectionId, connectionId)
      : await findDestination(destinationId, connectionId);
    if (!destination) return res.status(404).json({ message: 'Active SFTP destination not found for this connection.' });
    let safeName;
    try {
      safeName = safeBackupFileName(fileName);
    } catch (validationError) {
      return res.status(400).json({ message: validationError.message });
    }
    const access = await getBackupConnectionAccess(connectionId, req.user, database ? [database] : []);
    if (access.status) return res.status(access.status).json({ message: access.message });
    const expectedExtension = access.connection.type === 'mongodb' ? '.json' : '.sql';
    if (path.extname(safeName).toLowerCase() !== expectedExtension) {
      return res.status(400).json({ message: `This connection requires a ${expectedExtension} backup file.` });
    }
    const sourceTransfer = await SftpTransfer.findOne({
      ...(standalone
        ? {
          $or: [
            { sftpConnectionId: destination._id },
            ...(destination.legacyDestinationId ? [{ destinationId: destination.legacyDestinationId }] : []),
          ],
        }
        : { destinationId: destination._id }),
      fileName: safeName,
      operation: 'upload',
      status: 'success',
    }).select('sha256 bytes').lean();
    if (!sourceTransfer?.sha256) {
      return res.status(404).json({ message: 'This file is not a verified backup created by this application.' });
    }

    transfer = await SftpTransfer.create({
      destinationId: standalone ? null : destination._id,
      sftpConnectionId: standalone ? destination._id : null,
      destinationName: destination.name,
      connectionId,
      actorId: req.user.id,
      operation: 'restore',
      fileName: safeName,
      targetDatabase: database || '',
    });
    downloaded = await downloadBackup(destination, safeName);
    const actualHash = await hashFile(downloaded.localPath);
    if (
      downloaded.bytes !== sourceTransfer.bytes ||
      !crypto.timingSafeEqual(Buffer.from(actualHash, 'hex'), Buffer.from(sourceTransfer.sha256, 'hex'))
    ) {
      throw new Error('SFTP backup integrity check failed.');
    }
    transfer.bytes = downloaded.bytes;
    transfer.sha256 = actualHash;

    req.file = { path: downloaded.localPath, originalname: safeName };
    req.query = {
      ...req.query,
      connectionId: String(connectionId),
      database: database || '',
      ...(access.connection.type === 'oracle' ? { replaceSchema: 'true' } : {}),
    };
    await require('./backupController').restoreBackup(req, res);
    await fs.promises.rm(downloaded.localPath, { force: true });
    transfer.status = res.statusCode < 400 ? 'success' : 'failed';
    transfer.errorCode = transfer.status === 'failed' ? 'SFTP_RESTORE_FAILED' : null;
    transfer.finishedAt = new Date();
    transfer.durationMs = Math.max(0, transfer.finishedAt.getTime() - transfer.createdAt.getTime());
    await transfer.save();
    const { logAuditTrail } = require('../utils/auditLogger');
    await logAuditTrail(connectionId, req.user.id, transfer.status === 'success' ? 'SFTP_BACKUP_RESTORE' : 'SFTP_BACKUP_RESTORE_FAILED', `${transfer.status === 'success' ? 'Restored' : 'Failed to restore'} SFTP backup "${safeName}" into "${database}".`);
  } catch (err) {
    if (transfer) {
      transfer.status = 'failed';
      transfer.errorCode = 'SFTP_RESTORE_FAILED';
      transfer.finishedAt = new Date();
      transfer.durationMs = Math.max(0, transfer.finishedAt.getTime() - transfer.createdAt.getTime());
      await transfer.save().catch((saveErr) => console.error('Could not record SFTP restore failure:', saveErr.message));
      const { logAuditTrail } = require('../utils/auditLogger');
      await logAuditTrail(transfer.connectionId, req.user.id, 'SFTP_BACKUP_RESTORE_FAILED', `SFTP backup restore failed for "${transfer.fileName}".`);
    }
    if (downloaded?.localPath) await fs.promises.rm(downloaded.localPath, { force: true });
    console.error('SFTP restore failed:', err.message);
    if (!res.headersSent) res.status(502).json({ message: 'Could not restore the backup from SFTP.' });
  }
};

module.exports = exports;
