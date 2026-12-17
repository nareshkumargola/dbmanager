const mysql = require('mysql2/promise');
const { Pool } = require('pg');
const { MongoClient } = require('mongodb');
const {
  CERTIFICATE_ERROR, cloudConfigError, isCertificateError, mongoTlsOptions, oracleConnectOptions, tlsOptions,
} = require('./connectionTls');
const { decryptSecret } = require('../utils/connectionSecrets');
const agentHub = require('../services/agentHub');

const AGENT_ENGINES = ['mysql', 'postgresql'];
const defaultPort = (type) => (type === 'mysql' ? 3306 : type === 'postgresql' ? 5432 : null);

const agentNameOf = async (agentId) => {
  const Agent = require('../models/agentModel');
  return Agent.findById(agentId).select('name revokedAt').lean();
};

// A connection reached through a DMS Agent: the driver connects to a local tunnel port, and the
// agent on the client's network opens the real host:port. Checked first, so a wrong address
// or an agent that is offline gives a clear message.
const throughAgent = async (config) => {
  if (!config.agent) return config;
  if (!AGENT_ENGINES.includes(config.type)) {
    throw new Error('Agents can reach MySQL and PostgreSQL databases for now.');
  }
  const agent = await agentNameOf(config.agent);
  if (!agent || agent.revokedAt) {
    const err = new Error('The agent chosen for this connection was removed. Edit the connection and pick another one.');
    err.code = 'AGENT_OFFLINE';
    throw err;
  }
  const port = config.port || defaultPort(config.type);
  await agentHub.probeTarget(config.agent, config.host, port, agent.name);
  const endpoint = await agentHub.tunnelEndpoint(config.agent, config.host, port, agent.name);
  return { ...config, host: endpoint.host, port: endpoint.port, agentTarget: `${config.host}:${port}` };
};

// Active connections store karo — memory mein
const activeConnections = new Map();

// Cloud databases are further away and need a TLS handshake, so they get longer to answer
// How long to wait for a database connection. 3 seconds was too short for servers on a private
// network or VPN, and for a busy pool (the same limit covers waiting for a free connection).
const CONNECT_TIMEOUT_MS = 10000;
const connectTimeout = (config, localMs) => (config.cloudProvider ? CONNECT_TIMEOUT_MS : localMs);

// ─── MYSQL CONNECT ────────────────────────────────
const connectMySQL = async (config) => {
  const poolConfig = {
    host: config.host,
    port: parseInt(config.port) || 3306,
    user: config.username,
    password: config.password,
    waitForConnections: true,
    connectionLimit: 5,
    authPlugins: undefined,
    ssl: tlsOptions(config),
    multipleStatements: true,
    connectTimeout: connectTimeout(config, CONNECT_TIMEOUT_MS),
  };

  // Database optional hai — sirf tab add karo jab ho
  if (config.database) {
    poolConfig.database = config.database;
  }

  const pool = mysql.createPool(poolConfig);
  const conn = await pool.getConnection();
  conn.release();
  return pool;
};

// ─── POSTGRESQL CONNECT ───────────────────────────
const connectPostgreSQL = async (config) => {
  const poolConfig = {
    host: config.host,
    port: parseInt(config.port) || 5432,
    user: config.username,
    password: config.password,
    database: config.database || 'postgres',
    // Shared by everyone using this database plus the background checks; idle ones close after 30s
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: connectTimeout(config, CONNECT_TIMEOUT_MS),
  };

  const ssl = tlsOptions(config);
  if (ssl) {
    poolConfig.ssl = ssl;
  }

  const pool = new Pool(poolConfig);
  // An idle connection that the server (or an agent's tunnel) closes is reported here. Without a
  // listener Node treats it as an uncaught error and the whole app server stops. The pool drops
  // that connection and opens a new one when it is next needed.
  pool.on('error', (err) => {
    console.warn(`PostgreSQL idle connection to ${config.agentTarget || `${config.host}:${config.port}`} closed: ${err.message}`);
  });

  // Verify connection by connecting a client and releasing it immediately
  const client = await pool.connect();
  client.release();
  return pool;
};

// ─── MONGODB CONNECT ──────────────────────────────
const connectMongoDB = async (config) => {
  const client = new MongoClient(config.connectionString, {
    serverSelectionTimeoutMS: connectTimeout(config, 2000), // Fail fast on offline hosts
    maxPoolSize: 5,
    minPoolSize: 0,
    waitQueueTimeoutMS: 10000,
    ...mongoTlsOptions(config),
  });
  await client.connect();
  return client;
};

// ─── ORACLE CONNECT ───────────────────────────────
const connectOracle = async (config) => {
  const oracledb = require('oracledb');
  oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
  
  // Thin mode has connectString = host:port/serviceName
  const conn = await oracledb.getConnection(oracleConnectOptions(config));
  return conn;
};

// ─── CONNECTION GET OR CREATE ─────────────────────
const getConnection = async (connectionDoc, targetDatabase = null) => {
  const targetDb = targetDatabase || connectionDoc.database;
  const key = `${connectionDoc._id.toString()}${targetDb ? `_${targetDb}` : ''}`;

  // Through an agent that is not connected right now: say so, instead of a dropped connection
  if (connectionDoc.agent && !agentHub.isOnline(connectionDoc.agent)) {
    const agent = await agentNameOf(connectionDoc.agent);
    throw new agentHub.AgentOfflineError(agent?.name);
  }

  // Pehle se connected hai?
  if (activeConnections.has(key)) {
    const cached = activeConnections.get(key);
    // Oracle uses a single raw connection (not a self-healing pool), so check it is still
    // alive before reusing it; otherwise a dropped network link breaks every request.
    if (cached.type !== 'oracle') return cached;
    try {
      if (cached.conn.isHealthy() === false) throw new Error('Oracle connection is not healthy');
      await cached.conn.ping();
      return cached;
    } catch (err) {
      console.warn(`Oracle connection ${key} was broken (${err.message}); reconnecting...`);
      activeConnections.delete(key);
      try { await cached.conn.close(); } catch { /* already closed */ }
    }
  }

  // Connection config prepare karo
  let configToUse = connectionDoc.toObject ? connectionDoc.toObject() : { ...connectionDoc };
  configToUse.password = decryptSecret(configToUse.password);
  configToUse.connectionString = decryptSecret(configToUse.connectionString);
  if (targetDb && configToUse.type !== 'oracle') {
    configToUse.database = targetDb;
  }
  configToUse = await throughAgent(configToUse);

  // Naya connection banao
  let conn;
  switch (configToUse.type) {
    case 'mysql':
      conn = await connectMySQL(configToUse);
      break;
    case 'postgresql':
      conn = await connectPostgreSQL(configToUse);
      break;
    case 'mongodb':
      conn = await connectMongoDB(configToUse);
      break;
    case 'oracle':
      conn = await connectOracle(configToUse);
      break;
    default:
      throw new Error('Unsupported database type!');
  }

  // Save karo memory mein
  activeConnections.set(key, { conn, type: configToUse.type });
  return { conn, type: configToUse.type };
};

// ─── CONNECTION TEST ──────────────────────────────
const testConnection = async (config) => {
  if (config.cloudProvider) {
    const problem = cloudConfigError(config);
    if (problem) return { success: false, message: problem };
  }
  try {
    config = await throughAgent(config);
    switch (config.type) {
      case 'mysql': {
        const pool = await connectMySQL(config);
        await pool.end();
        break;
      }
      case 'postgresql': {
        const pool = await connectPostgreSQL(config);
        await pool.end();
        break;
      }
      case 'mongodb': {
        const client = await connectMongoDB(config);
        await client.close();
        break;
      }
      case 'oracle': {
        const conn = await connectOracle(config);
        await conn.close();
        break;
      }
      default:
        throw new Error('Unsupported database type!');
    }
    return { success: true, message: 'Connection successful!' };
  } catch (err) {
    if (config.cloudProvider && isCertificateError(err)) {
      return { success: false, message: CERTIFICATE_ERROR };
    }
    return { success: false, message: err.message };
  }
};

// ─── CONNECTION CLOSE ─────────────────────────────
const closeConnection = async (connectionId) => {
  const prefix = connectionId.toString();
  for (const [key, item] of activeConnections.entries()) {
    if (key === prefix || key.startsWith(`${prefix}_`)) {
      const { conn, type } = item;
      try {
        if (type === 'mysql') await conn.end();
        if (type === 'postgresql') await conn.end();
        if (type === 'mongodb') await conn.close();
        if (type === 'oracle') await conn.close();
      } catch (err) {
        console.error('Close error:', err.message);
      }
      activeConnections.delete(key);
    }
  }
};

module.exports = { getConnection, testConnection, closeConnection, CONNECT_TIMEOUT_MS };