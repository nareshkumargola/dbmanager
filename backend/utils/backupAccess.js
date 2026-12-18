const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const User = require('../models/userModel');

const getBackupConnectionAccess = async (connectionId, user, databaseNames = []) => {
  if (!mongoose.Types.ObjectId.isValid(connectionId)) {
    return { status: 400, message: 'A valid connectionId is required.' };
  }

  const connection = await Connection.findById(connectionId);
  if (!connection) return { status: 404, message: 'Connection not found!' };
  if (user.role === 'admin') return { connection };

  const userId = String(user.id);
  const isOwner = String(connection.user) === userId;
  const isShared = (connection.allowedUsers || []).some((id) => String(id) === userId);
  if (!isOwner && !isShared) {
    return { status: 403, message: 'You do not have access to this connection!' };
  }

  const account = await User.findById(userId).select('allowedConnections').lean();
  const scopedConnection = account?.allowedConnections?.find(
    (item) => String(item.connectionId) === String(connection._id),
  );
  const allowedDatabases = scopedConnection?.databases || [];
  if (allowedDatabases.length > 0) {
    if (databaseNames.length === 0 || databaseNames.some((name) => !allowedDatabases.includes(name))) {
      return { status: 403, message: 'Your access does not include one or more requested databases.' };
    }
  }

  return { connection };
};

module.exports = { getBackupConnectionAccess };
