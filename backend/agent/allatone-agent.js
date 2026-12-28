#!/usr/bin/env node
// Allatone DMS Agent
//
// Runs on a server inside a client's network and lets the Allatone DMS reach databases there.
// It only connects OUT to the DMS (HTTPS / WebSocket on the DMS address), so no port has to be
// opened on the client side. It forwards database traffic and nothing else.
//
// First time (the setup page gives this command with the right values):
//   node allatone-agent.js --join <invite-code> --server https://your-dms/api
// After that, just:
//   node allatone-agent.js
// Limit which databases the DMS may reach (recommended), then restart the service:
//   node allatone-agent.js --allow 192.168.1.20:5432,192.168.1.21:3306 --save-only
// Other options:
//   --log <file>     also write the log to a file
//   --config <file>  settings file (default: agent-config.json next to this file)
//   --version        print the version
//
// Needs Node.js 18 or newer. Node 22+ has WebSocket built in; on older versions install "ws".


'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const VERSION = '1.0.1';
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_FRAME = 256 * 1024;
const OPEN_TIMEOUT_MS = 10000;
const MAX_FRAME = 256 * 1024;

// ── Settings ──
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);
const configPath = path.resolve(arg('config') || path.join(__dirname, 'agent-config.json'));
// --log <file>: also write every line to this file (a Windows task has no console to read)
const logFile = arg('log') ? path.resolve(arg('log')) : null;

const log = (...parts) => {
  const line = [new Date().toISOString(), ...parts].join(' ');
  console.log(line);
  if (logFile) {
    try { fs.appendFileSync(logFile, `${line}\n`); } catch { /* the log is optional */ }
  }
};

const readConfig = () => {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
};
const writeConfig = (config) => {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch { /* Windows */ }
};

const parseAllow = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

// "host:port", "host" (any port) or "*" (anything; not recommended)
const allowed = (allow, host, port) => {
  if (!allow || allow.length === 0) return true;
  const h = String(host).toLowerCase();
  return allow.some((entry) => {
    const e = entry.toLowerCase();
    if (e === '*') return true;
    const [eh, ep] = e.includes(':') ? [e.slice(0, e.lastIndexOf(':')), e.slice(e.lastIndexOf(':') + 1)] : [e, ''];
    return eh === h && (!ep || ep === '*' || Number(ep) === Number(port));
  });
};

const getWebSocket = () => {
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  try {
    return require('ws');
  } catch {
    console.error('This Node.js has no built-in WebSocket. Use Node.js 22 or newer, or run "npm install ws" next to this file.');
    process.exit(1);
  }
  return null;
};

// ── Joining with an invite code ──
const join = async (server, code) => {
  const base = String(server).replace(/\/+$/, '');
  const res = await fetch(`${base}/agents/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, hostname: os.hostname(), platform: `${os.platform()} ${os.arch()}`, version: VERSION }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `The DMS refused the invite (HTTP ${res.status}).`);
  const config = { ...readConfig(), server: base, agentId: body.agentId, name: body.name, token: body.token };
  writeConfig(config);
  log(`Joined as "${body.name}". Settings saved in ${configPath}`);
  return config;
};

// ── The tunnel ──
const run = (config) => {
  const WS = getWebSocket();
  const url = `${config.server.replace(/^http/i, 'ws')}/agents/connect`;
  let delay = 1000;
  let stopped = false;
  let current = null; // the WebSocket in use; events from an older one are ignored

  const connect = () => {
    log(`Connecting to ${url} ...`);
    const ws = new WS(url);
    current = ws;
    ws.binaryType = 'arraybuffer';
    const streams = new Map(); // id -> net.Socket

    const send = (message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };
    const sendData = (id, chunk) => {
      const frame = Buffer.allocUnsafe(4 + chunk.length);
      frame.writeUInt32BE(id, 0);
      chunk.copy(frame, 4);
      ws.send(frame);
    };
    const waitForRoom = (socket) => {
      if (ws.bufferedAmount <= MAX_BUFFERED || socket.isPaused()) return;
      socket.pause();
      const timer = setInterval(() => {
        if (socket.destroyed || ws.readyState !== 1 || ws.bufferedAmount <= MAX_BUFFERED / 2) {
          clearInterval(timer);
          if (!socket.destroyed) socket.resume();
        }
      }, 20);
    };

    const openStream = ({ id, host, port }) => {
      if (!allowed(config.allow, host, port)) {
        log(`Refused ${host}:${port} (not in the allow-list)`);
        send({ t: 'open_failed', id, error: `${host}:${port} is not in this agent's allow-list` });
        return;
      }
      const socket = net.connect({ host, port: Number(port) });
      let opened = false;
      socket.setTimeout(OPEN_TIMEOUT_MS, () => {
        if (!opened) socket.destroy(new Error(`no answer from ${host}:${port}`));
      });
      socket.once('connect', () => {
        opened = true;
        socket.setTimeout(0);
        streams.set(id, socket);
        send({ t: 'opened', id });
      });
      socket.on('data', (chunk) => {
        for (let offset = 0; offset < chunk.length; offset += MAX_FRAME) {
          sendData(id, chunk.subarray(offset, Math.min(chunk.length, offset + MAX_FRAME)));
        }
        waitForRoom(socket);
      });
      socket.on('error', (err) => {
        if (!opened) send({ t: 'open_failed', id, error: err.code ? `${err.code} ${host}:${port}` : err.message });
      });
      socket.on('close', () => {
        if (streams.delete(id)) send({ t: 'close', id });
      });
    };

    ws.onopen = () => {
      send({ t: 'auth', token: config.token, hostname: os.hostname(), platform: `${os.platform()} ${os.arch()}`, version: VERSION, allow: config.allow || [] });
    };

    ws.onmessage = (event) => {
      const data = event.data;
      if (typeof data === 'string') {
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (message.t === 'ready') {
          delay = 1000;
          log(`Connected as "${message.name}". ${config.allow && config.allow.length ? `Allowed: ${config.allow.join(', ')}` : 'No allow-list: any database this server can reach may be used. Add one with --allow.'}`);
        } else if (message.t === 'open') {
          openStream(message);
        } else if (message.t === 'close') {
          const socket = streams.get(message.id);
          streams.delete(message.id);
          if (socket) socket.end();
        } else if (message.t === 'error') {
          log(`DMS: ${message.error}`);
        }
        return;
      }
      const frame = Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      if (frame.length < 4) return;
      const socket = streams.get(frame.readUInt32BE(0));
      if (socket && !socket.destroyed) socket.write(frame.subarray(4));
    };

    ws.onclose = (event) => {
      for (const socket of streams.values()) socket.destroy();
      streams.clear();
      if (ws !== current) return;
      if (event.code === 4409) {
        log('Another copy of this agent connected with the same settings, so this copy stops.');
        stopped = true;
        return;
      }
      if (event.code === 4401) {
        log('The DMS no longer accepts this agent. Ask your DMS admin for a new invite link.');
        stopped = true;
        process.exitCode = 2;
        return;
      }
      if (stopped) return;
      log(`Disconnected (${event.code || 'network'}). Trying again in ${Math.round(delay / 1000)}s`);
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    };
    ws.onerror = () => { /* onclose follows */ };
  };

  connect();
  const stop = () => { stopped = true; process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
};

// ── Start ──
(async () => {
  if (has('version')) {
    console.log(VERSION);
    return;
  }
  let config = readConfig();
  if (arg('allow') !== undefined) {
    config.allow = parseAllow(arg('allow'));
    if (config.token) writeConfig(config);
  }
  // Change a setting (such as --allow) without starting a second copy; restart the service after
  if (has('save-only')) {
    if (!config.token) {
      console.error(`Not set up yet, nothing to change. Settings file: ${configPath}`);
      process.exit(1);
    }
    log(`Saved. Allowed: ${config.allow && config.allow.length ? config.allow.join(', ') : 'any database (no allow-list)'}. Restart the agent to use it.`);
    return;
  }
  if (arg('join')) {
    const server = arg('server') || config.server;
    if (!server) {
      console.error('Give the DMS address with --server, for example --server https://your-dms/api');
      process.exit(1);
    }
    // Started again with the same command (for example a container restart): already joined
    if (config.token && config.server === String(server).replace(/\/+$/, '') && !has('force-join')) {
      log(`Already joined as "${config.name}"; using the saved settings.`);
    } else {
      config = { ...(await join(server, arg('join'))), ...(config.allow ? { allow: config.allow } : {}) };
      writeConfig(config);
    }
    if (has('join-only')) return;
  }
  if (!config.token || !config.server) {
    console.error(`Not set up yet. Run the command from the DMS setup page (it has --join). Settings file: ${configPath}`);
    process.exit(1);
  }
  run(config);
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
