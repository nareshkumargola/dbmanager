// DMS side of the Agent tunnel.
//
// An Agent runs on a client's network and connects OUT to this server over a WebSocket
// (/api/agents/connect), so the client opens no port. For each database reached through an
// agent this hub listens on a local port (127.0.0.1, random). The normal database drivers
// connect to that port, and every TCP connection becomes a "stream" sent through the agent,
// which opens the real connection to the database on its own network.
//
// Frames on the WebSocket:
//   text   JSON control messages: auth, ready, open, opened, open_failed, close, hello
//   binary [4-byte stream id][bytes] for database traffic

const crypto = require('crypto');
const net = require('net');
const { WebSocketServer } = require('ws');
const Agent = require('../models/agentModel');

const CONNECT_PATH = '/api/agents/connect';
const AUTH_TIMEOUT_MS = 10000;
const OPEN_TIMEOUT_MS = 15000;
const PING_EVERY_MS = 25000;
const MAX_BUFFERED = 4 * 1024 * 1024; // pause a database socket when this much waits to be sent
const MAX_FRAME = 256 * 1024;
const MAX_ALLOW_ENTRIES = 200;

const hashSecret = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

const online = new Map(); // agentId -> session
const endpoints = new Map(); // `${agentId}|${host}|${port}` -> { server, port }

class AgentOfflineError extends Error {
  constructor(name) {
    super(`The agent "${name || 'unknown'}" that reaches this database is offline.`);
    this.code = 'AGENT_OFFLINE';
    this.agentName = name;
  }
}

const dataFrame = (id, chunk) => {
  const frame = Buffer.allocUnsafe(4 + chunk.length);
  frame.writeUInt32BE(id, 0);
  chunk.copy(frame, 4);
  return frame;
};

const sendJson = (ws, message) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
};

// Keeps a database socket from filling memory while the WebSocket is slow
const waitForRoom = (session, socket) => {
  if (session.ws.bufferedAmount <= MAX_BUFFERED || socket.isPaused()) return;
  socket.pause();
  const timer = setInterval(() => {
    if (socket.destroyed || session.closed || session.ws.bufferedAmount <= MAX_BUFFERED / 2) {
      clearInterval(timer);
      if (!socket.destroyed) socket.resume();
    }
  }, 20);
};

const closeSession = (session, reason, code = 1000) => {
  if (session.closed) return;
  session.closed = true;
  clearInterval(session.pinger);
  for (const stream of session.streams.values()) stream.socket.destroy();
  session.streams.clear();
  for (const probe of session.probes.values()) {
    clearTimeout(probe.timer);
    probe.reject(new AgentOfflineError(session.name));
  }
  session.probes.clear();
  if (online.get(session.agentId) === session) online.delete(session.agentId);
  Agent.updateOne({ _id: session.agentId }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
  try { session.ws.close(code, reason || 'closed'); } catch { /* already closed */ }
};

// One local TCP connection from a database driver -> one stream through the agent
const openStream = (session, socket, host, port) => {
  session.nextId = (session.nextId % 0xfffffff0) + 1;
  const id = session.nextId;
  const stream = { id, socket, opened: false, pending: [] };
  session.streams.set(id, stream);

  const fail = (message) => {
    session.streams.delete(id);
    socket.destroy(new Error(message));
  };
  const openTimer = setTimeout(() => {
    if (!stream.opened) {
      sendJson(session.ws, { t: 'close', id });
      fail(`The agent did not reach ${host}:${port} in time.`);
    }
  }, OPEN_TIMEOUT_MS);
  stream.openTimer = openTimer;

  socket.on('data', (chunk) => {
    if (!stream.opened) {
      stream.pending.push(chunk);
      return;
    }
    for (let offset = 0; offset < chunk.length; offset += MAX_FRAME) {
      session.ws.send(dataFrame(id, chunk.subarray(offset, Math.min(chunk.length, offset + MAX_FRAME))));
    }
    waitForRoom(session, socket);
  });
  socket.on('close', () => {
    clearTimeout(openTimer);
    if (session.streams.delete(id)) sendJson(session.ws, { t: 'close', id });
  });
  socket.on('error', () => {});

  sendJson(session.ws, { t: 'open', id, host, port });
};

const handleControl = (session, message) => {
  const probe = session.probes.get(message.id);
  if (probe && (message.t === 'opened' || message.t === 'open_failed')) {
    clearTimeout(probe.timer);
    session.probes.delete(message.id);
    if (message.t === 'opened') {
      sendJson(session.ws, { t: 'close', id: message.id });
      probe.resolve();
    } else {
      const err = new Error(`The agent "${session.name}" could not reach ${probe.target}: ${String(message.error || 'refused').slice(0, 200)}`);
      err.code = 'AGENT_TARGET_FAILED';
      probe.reject(err);
    }
    return;
  }
  const stream = session.streams.get(message.id);
  if (message.t === 'opened' && stream) {
    clearTimeout(stream.openTimer);
    stream.opened = true;
    for (const chunk of stream.pending) {
      for (let offset = 0; offset < chunk.length; offset += MAX_FRAME) {
        session.ws.send(dataFrame(stream.id, chunk.subarray(offset, Math.min(chunk.length, offset + MAX_FRAME))));
      }
    }
    stream.pending = [];
  } else if (message.t === 'open_failed' && stream) {
    clearTimeout(stream.openTimer);
    session.streams.delete(stream.id);
    // Surfaces to the driver as a closed connection; the reason is kept for the error message
    session.lastOpenError = String(message.error || 'refused').slice(0, 200);
    stream.socket.destroy(new Error(`The agent could not reach the database: ${session.lastOpenError}`));
  } else if (message.t === 'close' && stream) {
    session.streams.delete(stream.id);
    stream.socket.end();
  } else if (message.t === 'hello') {
    // The agent reports a new allow-list or version without reconnecting
    const update = {};
    if (Array.isArray(message.allow)) update.allow = message.allow.map(String).slice(0, MAX_ALLOW_ENTRIES);
    if (message.version) update.version = String(message.version).slice(0, 40);
    if (Object.keys(update).length) Agent.updateOne({ _id: session.agentId }, { $set: update }).catch(() => {});
  }
};

const handleData = (session, frame) => {
  if (frame.length < 4) return;
  const stream = session.streams.get(frame.readUInt32BE(0));
  if (stream && !stream.socket.destroyed) stream.socket.write(frame.subarray(4));
};

// The agent's first message must be { t: 'auth', token, ... } within AUTH_TIMEOUT_MS
const authenticate = (ws, req) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no auth message')), AUTH_TIMEOUT_MS);
  ws.once('message', async (data, isBinary) => {
    clearTimeout(timer);
    try {
      if (isBinary) throw new Error('auth must be text');
      const message = JSON.parse(String(data));
      if (message.t !== 'auth' || typeof message.token !== 'string' || message.token.length < 20) throw new Error('bad auth message');
      const agent = await Agent.findOne({ tokenHash: hashSecret(message.token), revokedAt: null });
      if (!agent) throw new Error('unknown or revoked agent');
      const update = {
        lastSeenAt: new Date(),
        lastAddress: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 60),
      };
      if (message.hostname) update.hostname = String(message.hostname).slice(0, 120);
      if (message.platform) update.platform = String(message.platform).slice(0, 40);
      if (message.version) update.version = String(message.version).slice(0, 40);
      if (Array.isArray(message.allow)) update.allow = message.allow.map(String).slice(0, MAX_ALLOW_ENTRIES);
      await Agent.updateOne({ _id: agent._id }, { $set: update });
      resolve(agent);
    } catch (err) {
      reject(err);
    }
  });
});

const handleAgentSocket = async (ws, req) => {
  let agent;
  try {
    agent = await authenticate(ws, req);
  } catch (err) {
    sendJson(ws, { t: 'error', error: 'Not allowed. Join again with a new invite link.' });
    ws.close(4401, 'unauthorized');
    return;
  }

  const agentId = String(agent._id);
  // A newer connection from the same agent replaces the old one
  const previous = online.get(agentId);
  // A newer connection with the same key: another copy of the agent started. The older copy is
  // told so (4409) and stops, instead of reconnecting and pushing the new one out in a loop.
  if (previous) closeSession(previous, 'replaced', 4409);

  const session = { agentId, name: agent.name, ws, streams: new Map(), probes: new Map(), nextId: 0, closed: false, since: new Date() };
  online.set(agentId, session);
  session.pinger = setInterval(() => {
    if (session.alive === false) return closeSession(session, 'no answer');
    session.alive = false;
    try { ws.ping(); } catch { /* closing */ }
    Agent.updateOne({ _id: agentId }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
    return undefined;
  }, PING_EVERY_MS);
  ws.on('pong', () => { session.alive = true; });

  ws.on('message', (data, isBinary) => {
    session.alive = true;
    if (isBinary) return handleData(session, Buffer.isBuffer(data) ? data : Buffer.from(data));
    try {
      handleControl(session, JSON.parse(String(data)));
    } catch { /* ignore a bad control message */ }
    return undefined;
  });
  ws.on('close', () => closeSession(session));
  ws.on('error', () => closeSession(session));

  sendJson(ws, { t: 'ready', agentId, name: agent.name });
};

/** Accepts agent WebSockets on the existing HTTP server, next to socket.io. */
const attachAgentHub = (server) => {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const path = String(req.url || '').split('?')[0];
    if (path !== CONNECT_PATH) return; // socket.io and others handle their own paths
    wss.handleUpgrade(req, socket, head, (ws) => handleAgentSocket(ws, req));
  });
  return wss;
};

const isOnline = (agentId) => online.has(String(agentId));
const onlineInfo = (agentId) => {
  const session = online.get(String(agentId));
  return session ? { since: session.since, streams: session.streams.size } : null;
};

/**
 * Local address that leads to host:port through the agent. The database drivers connect here.
 * Throws AgentOfflineError when the agent is not connected.
 */
const tunnelEndpoint = async (agentId, host, port, agentName) => {
  const id = String(agentId);
  if (!online.has(id)) throw new AgentOfflineError(agentName);
  const key = `${id}|${host}|${port}`;
  const known = endpoints.get(key);
  if (known) return { host: '127.0.0.1', port: known.port };

  const server = net.createServer((socket) => {
    const session = online.get(id);
    if (!session) {
      socket.destroy(new AgentOfflineError(agentName));
      return;
    }
    openStream(session, socket, host, Number(port));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const entry = { server, port: server.address().port };
  endpoints.set(key, entry);
  return { host: '127.0.0.1', port: entry.port };
};

/**
 * Asks the agent whether it can open host:port, so a wrong address or a target outside the
 * client's allow-list gives a clear message instead of a dropped connection.
 */
const probeTarget = (agentId, host, port, agentName) => new Promise((resolve, reject) => {
  const session = online.get(String(agentId));
  if (!session) {
    reject(new AgentOfflineError(agentName));
    return;
  }
  session.nextId = (session.nextId % 0xfffffff0) + 1;
  const id = session.nextId;
  const target = `${host}:${port}`;
  const timer = setTimeout(() => {
    session.probes.delete(id);
    const err = new Error(`The agent "${session.name}" did not reach ${target} in time.`);
    err.code = 'AGENT_TARGET_FAILED';
    reject(err);
  }, OPEN_TIMEOUT_MS);
  session.probes.set(id, { resolve, reject, timer, target });
  sendJson(session.ws, { t: 'open', id, host, port: Number(port) });
});

/** Disconnects an agent now (used when it is revoked or deleted). */
const disconnectAgent = (agentId, reason = 'revoked') => {
  const id = String(agentId);
  const session = online.get(id);
  if (session) {
    sendJson(session.ws, { t: 'error', error: 'This agent was removed by an admin.' });
    closeSession(session, reason);
  }
  for (const [key, entry] of endpoints.entries()) {
    if (key.startsWith(`${id}|`)) {
      entry.server.close();
      endpoints.delete(key);
    }
  }
};

module.exports = {
  attachAgentHub, tunnelEndpoint, probeTarget, isOnline, onlineInfo, disconnectAgent, hashSecret, AgentOfflineError, CONNECT_PATH,
};
