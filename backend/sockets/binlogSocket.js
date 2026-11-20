const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/userModel');
const Connection = require('../models/connectionModel');

// A socket only joins a connection's room (live captured changes) after the same checks as the
// REST routes: a valid session, the binlog permission and access to that connection.
const canWatch = async (connectionId, token) => {
  if (!token || !mongoose.isValidObjectId(connectionId)) return false;
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return false;
  }
  const user = await User.findById(decoded.id).select('role permissions tokenVersion');
  if (!user || (decoded.tv || 0) !== (user.tokenVersion || 0)) return false;
  if (user.role !== 'admin' && user.permissions?.binlog !== true) return false;
  const connection = await Connection.findById(connectionId).select('user allowedUsers');
  if (!connection) return false;
  const id = String(user._id);
  return user.role === 'admin' || String(connection.user) === id || (connection.allowedUsers || []).some((u) => String(u) === id);
};

module.exports = (io) => {
  io.on('connection', (socket) => {
    socket.on('join_connection', async (payload) => {
      const connectionId = payload && typeof payload === 'object' ? String(payload.connectionId || '') : '';
      try {
        if (await canWatch(connectionId, payload?.token)) {
          socket.join(`connection_${connectionId}`);
          socket.emit('join_connection_ok', { connectionId });
        } else {
          socket.emit('join_connection_denied', { connectionId });
        }
      } catch (err) {
        console.error('Socket room check failed:', err.message);
        socket.emit('join_connection_denied', { connectionId });
      }
    });

    socket.on('leave_connection', (payload) => {
      const connectionId = payload && typeof payload === 'object' ? String(payload.connectionId || '') : String(payload || '');
      if (connectionId) socket.leave(`connection_${connectionId}`);
    });
  });
};
