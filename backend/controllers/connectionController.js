const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const { getConnection, testConnection, closeConnection, CONNECT_TIMEOUT_MS } = require('../connections/connectionManager');
const { runPgEditorQueryDetailed, getQueryTimeoutSeconds } = require('../utils/pgEditorQuery');
const { describeQueryError } = require('../utils/queryErrors');
const { saveHistory } = require('./queryHistoryController');
const { recordAppChange } = require('../services/changeLog');
const { logAuditTrail } = require('../utils/auditLogger');
const { restoreMaskedPassword } = require('../utils/connectionString');
const { mergeViews } = require('../utils/viewUtils');
const { splitOracleStatements } = require('../utils/oracleQueryUtils');
const { collectDatabaseStats } = require('../utils/databaseStatsCollector');
const pgCatalog = require('../utils/pgCatalog');
const mongoCatalog = require('../utils/mongoCatalog');
const oracleCatalog = require('../utils/oracleCatalog');
const { getStatsTrends, recordStatsSnapshot } = require('../utils/databaseStatsHistory');
const {
  addDefaultRowLimit: addMysqlDefaultRowLimit,
  limitEditorResults,
  MAX_RESULT_ROWS,
} = require('../utils/mysqlEditorQuery');
const { registerQueryExecution } = require('../utils/queryExecutionRegistry');
const {
  buildTablePage,
  parseTablePagination,
  quoteMySqlIdentifier,
  quoteQualifiedSqlIdentifier,
} = require('../utils/tablePagination');


const getObjectCounts = async (conn, type, database) => {
  const counts = { totalTables: 0, views: 0, procedures: 0, functions: 0, triggers: 0, indexes: 0, constraints: 0 };

  if (type === 'mysql') {
    // Each count is read on its own: one refused or slow query leaves the others
    const read = async (label, sql) => {
      try {
        const [rows] = await conn.execute(sql, [database]);
        return rows;
      } catch (err) {
        console.warn(`MySQL ${label} count skipped:`, err.message);
        return [];
      }
    };
    // Only TABLE_TYPE is read, so MySQL 5.7 and MariaDB do not open every table to count them
    const tableRows = await read('table', 'SELECT SUM(TABLE_TYPE = \'BASE TABLE\') AS totalTables, SUM(TABLE_TYPE = \'VIEW\') AS views FROM information_schema.tables WHERE TABLE_SCHEMA = ?');
    const routineRows = await read('routine', 'SELECT ROUTINE_TYPE, COUNT(*) AS count FROM information_schema.routines WHERE ROUTINE_SCHEMA = ? GROUP BY ROUTINE_TYPE');
    const triggerRows = await read('trigger', 'SELECT COUNT(*) AS count FROM information_schema.triggers WHERE trigger_schema = ?');
    const indexRows = await read('index', 'SELECT COUNT(DISTINCT TABLE_NAME, INDEX_NAME) AS count FROM information_schema.statistics WHERE table_schema = ?');
    const constraintRows = await read('constraint', 'SELECT COUNT(*) AS count FROM information_schema.table_constraints WHERE table_schema = ?');
    counts.totalTables = Number(tableRows[0]?.totalTables || 0);
    counts.views = Number(tableRows[0]?.views || 0);
    routineRows.forEach(row => {
      if (row.ROUTINE_TYPE === 'PROCEDURE') counts.procedures = Number(row.count || 0);
      if (row.ROUTINE_TYPE === 'FUNCTION') counts.functions = Number(row.count || 0);
    });
    counts.triggers = Number(triggerRows[0]?.count || 0);
    counts.indexes = Number(indexRows[0]?.count || 0);
    counts.constraints = Number(constraintRows[0]?.count || 0);
    return counts;
  }

  if (type === 'postgresql') {
    // pg_catalog: fast on big databases and not limited to objects this login has privileges on
    return pgCatalog.objectCounts(conn);
  }

  if (type === 'mongodb') {
    const db = conn.db(database || 'test');
    // nameOnly would leave out type and options, which tell views and validators apart
    const collections = await mongoCatalog.listCollections(db);
    const real = [];
    for (const collection of collections) {
      if (collection.type === 'view' || collection.options?.viewOn) {
        counts.views += 1;
        continue;
      }
      if (collection.name.startsWith('system.')) continue;
      counts.totalTables += 1;
      if (collection.options?.validator) counts.constraints += 1;
      real.push(collection.name);
    }
    // Indexes 20 collections at a time, and only for the first 1000, so a huge database stays quick
    const MAX_INDEXED = 1000;
    for (let i = 0; i < Math.min(real.length, MAX_INDEXED); i += 20) {
      const sizes = await Promise.all(real.slice(i, Math.min(i + 20, MAX_INDEXED)).map((name) => (
        db.collection(name).indexes().then((list) => list.length).catch(() => 0)
      )));
      counts.indexes += sizes.reduce((sum, n) => sum + n, 0);
    }
    return counts;
  }

  if (type === 'oracle') {
    // Each count on its own, recycle bin (BIN$) left out
    return oracleCatalog.objectCounts(conn);
  }

  return counts;
};

const checkAccess = (connection, user) => {
  if (user.role === 'admin') return true;
  if (connection.user.toString() === user.id) return true;
  if (connection.allowedUsers && connection.allowedUsers.some(u => u.toString() === user.id)) return true;
  return false;
};
exports.checkAccess = checkAccess;

// Network-level failures reaching the target database server (as opposed to SQL errors)
const UNREACHABLE_CODES = ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'NJS-500', 'NJS-501', 'NJS-503', 'NJS-510'];
const isUnreachableError = (err) =>
  UNREACHABLE_CODES.includes(err?.code) ||
  /ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|NJS-50[0-3]|NJS-510|server selection timed out/i.test(err?.message || '');

// Send a clear 503 when the database server can't be reached, otherwise the usual 500
const sendConnectionError = (res, err) => {
  if (isUnreachableError(err)) {
    return res.status(503).json({
      message: 'Cannot reach the database server. It may be down, or blocked by a firewall/VPN from this network.',
      error: err.message,
    });
  }
  return res.status(500).json({ message: `Database error: ${err.message}`, error: err.message });
};

// ─── SAARE CONNECTIONS DEKHO ──────────────────────
exports.getConnections = async (req, res) => {
  try {
    const query = req.user.role === 'admin'
      ? {}
      : {
          $or: [
            { user: req.user.id },
            { allowedUsers: req.user.id }
          ]
        };

    const connections = await Connection.find(query)
      .populate('user', 'name email role')
      .populate('allowedUsers', 'name email role')
      .select('-password') // Password hide karo
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, connections });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// The agent a connection goes through: undefined = not sent (keep), null = directly
const pickAgent = async (agentId, type, cloudProvider) => {
  if (agentId === undefined) return { value: undefined };
  if (!agentId) return { value: null };
  if (!mongoose.isValidObjectId(agentId)) return { error: 'Unknown agent.' };
  if (!['mysql', 'postgresql'].includes(type)) return { error: 'Agents can reach MySQL and PostgreSQL databases for now.' };
  if (cloudProvider) return { error: 'Cloud databases are reached directly, not through an agent.' };
  const Agent = require('../models/agentModel');
  const agent = await Agent.findOne({ _id: agentId, revokedAt: null, joinedAt: { $ne: null } }).select('_id name');
  if (!agent) return { error: 'That agent is not installed yet, or it was removed.' };
  return { value: agent._id, name: agent.name };
};
const sameAgent = (a, b) => String(a || '') === String(b || '');
const AGENT_CHANGED_MESSAGE = 'Please enter the password again when changing the agent.';

// ─── NAYA CONNECTION BANAO ────────────────────────
exports.createConnection = async (req, res) => {
  try {
    const {
      name, type, host, port,
      username, password, database,
      connectionString, ssl, accessMode,
      cloudProvider, cloudService, caCertificate
    } = req.body;

    if (cloudProvider && !Connection.schema.path('cloudProvider').enumValues.includes(cloudProvider)) {
      return res.status(400).json({ message: 'Unknown cloud provider.' });
    }

    const cloudCa = cloudProvider ? caCertificate : undefined;
    const picked = await pickAgent(req.body.agent, type, cloudProvider);
    if (picked.error) return res.status(400).json({ message: picked.error });

    // Pehle test karo
    const testResult = await testConnection({
      type, host, port, username,
      password, database, connectionString, ssl, cloudProvider, caCertificate: cloudCa,
      agent: picked.value || null,
    });

    if (!testResult.success) {
      return res.status(400).json({
        message: 'Connection failed!',
        error: testResult.message
      });
    }

    // Save karo
    const connection = await Connection.create({
      user: req.user.id,
      name, type, host,
      port: port || (type === 'mysql' ? 3306 : type === 'postgresql' ? 5432 : null),
      username, password, database,
      connectionString,
      ssl: cloudProvider ? true : ssl,
      accessMode: ['read', 'readwrite'].includes(accessMode) ? accessMode : 'readwrite',
      cloudProvider: cloudProvider || null,
      caCertificate: cloudCa || null,
      cloudService: cloudProvider && typeof cloudService === 'string' ? cloudService.trim().slice(0, 60) : null,
      agent: picked.value || null,
    });

    // Log to Audit Trail
    await logAuditTrail(
      connection._id,
      req.user.id,
      'CREATE_CONNECTION',
      `[${type.toUpperCase()}] Added new database connection: "${name}" (${host || 'localhost'}:${port || (type === 'mysql' ? 3306 : 5432)})${cloudProvider ? ` on ${cloudProvider}` : ''}${picked.name ? ` through agent "${picked.name}"` : ''}`
    );

    res.status(201).json({
      success: true,
      message: 'Connection save ho gaya!',
      connection: {
        ...connection.toJSON(),
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// A saved password must not be sent to a server that was just typed into the form
const hostChanged = (submitted, saved) => submitted !== undefined && String(submitted || '') !== String(saved || '');
const HOST_CHANGED_MESSAGE = 'Please enter the password again when changing the host.';

// ─── CONNECTION UPDATE KARO ───────────────────────
exports.updateConnection = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name, type, host, port,
      username, password, database,
      connectionString, ssl, accessMode, caCertificate
    } = req.body;

    const connection = await Connection.findById(id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (connection.user.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Permission denied!' });
    }

    const connType = type || connection.type;
    if (!password && connection.password && connType !== 'mongodb' && hostChanged(host, connection.host)) {
      return res.status(400).json({ message: HOST_CHANGED_MESSAGE });
    }
    const picked = await pickAgent(req.body.agent, connType, connection.cloudProvider);
    if (picked.error) return res.status(400).json({ message: picked.error });
    const connAgent = picked.value !== undefined ? picked.value : connection.agent;
    // A different agent means a different network: the saved password must not go there
    if (!password && connection.password && !sameAgent(connAgent, connection.agent)) {
      return res.status(400).json({ message: AGENT_CHANGED_MESSAGE });
    }
    const connHost = host !== undefined ? host : connection.host;
    const connPort = port !== undefined ? port : connection.port;
    const connUsername = username !== undefined ? username : connection.username;
    const connPassword = password ? password : connection.password;
    const connDatabase = database !== undefined ? database : connection.database;
    const restored = restoreMaskedPassword(connectionString, connection.connectionString);
    if (restored.error) {
      return res.status(400).json({ message: restored.error });
    }
    const connString = connectionString !== undefined ? restored.value : connection.connectionString;
    const connSsl = ssl !== undefined ? ssl : connection.ssl;
    const connCa = caCertificate !== undefined ? caCertificate : connection.caCertificate;
    const connAccessMode = ['read', 'readwrite'].includes(accessMode) ? accessMode : (connection.accessMode || 'readwrite');

    const testResult = await testConnection({
      type: connType,
      host: connHost,
      port: connPort,
      username: connUsername,
      password: connPassword,
      database: connDatabase,
      connectionString: connString,
      ssl: connSsl,
      cloudProvider: connection.cloudProvider,
      caCertificate: connCa,
      agent: connAgent || null,
    });

    if (!testResult.success) {
      return res.status(400).json({
        message: 'Connection test failed!',
        error: testResult.message
      });
    }

    await closeConnection(id);

    if (name) connection.name = name;
    if (type) connection.type = type;
    if (host !== undefined) connection.host = host;
    if (port !== undefined) connection.port = port;
    if (username !== undefined) connection.username = username;
    if (password) connection.password = password;
    if (database !== undefined) connection.database = database;
    if (connectionString !== undefined) connection.connectionString = connString;
    if (ssl !== undefined && !connection.cloudProvider) connection.ssl = ssl;
    if (caCertificate !== undefined && connection.cloudProvider) connection.caCertificate = caCertificate || null;
    if (picked.value !== undefined) connection.agent = picked.value;
    connection.accessMode = connAccessMode;

    await connection.save();

    // Log to Audit Trail
    await logAuditTrail(
      connection._id,
      req.user.id,
      'UPDATE_CONNECTION',
      `[${connection.type.toUpperCase()}] Updated connection parameters for "${connection.name}" (${connection.host}:${connection.port})`
    );

    res.status(200).json({
      success: true,
      message: 'Connection updated successfully!',
      connection: {
        ...connection.toJSON(),
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error updating connection', error: err.message });
  }
};

// ─── CONNECTION TEST KARO ─────────────────────────
exports.testConnectionRoute = async (req, res) => {
  try {
    const { type, host, port, username, database, ssl, connectionId } = req.body;
    let { password, connectionString, cloudProvider, caCertificate } = req.body;
    let agent = req.body.agent;

    // Testing a saved connection: the form has no password, so use the saved one
    if (connectionId) {
      if (!mongoose.isValidObjectId(connectionId)) {
        return res.status(400).json({ message: 'Invalid connection.' });
      }
      const saved = await Connection.findById(connectionId);
      if (!saved) {
        return res.status(404).json({ message: 'Connection not found!' });
      }
      if (saved.user.toString() !== req.user.id && req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Permission denied!' });
      }
      const restored = restoreMaskedPassword(connectionString, saved.connectionString);
      if (restored.error) {
        return res.status(400).json({ message: restored.error });
      }
      connectionString = restored.value;
      if (!password && saved.password && type !== 'mongodb' && hostChanged(host, saved.host)) {
        return res.status(400).json({ message: HOST_CHANGED_MESSAGE });
      }
      if (agent === undefined) agent = saved.agent;
      if (!password && saved.password && type !== 'mongodb' && !sameAgent(agent, saved.agent)) {
        return res.status(400).json({ message: AGENT_CHANGED_MESSAGE });
      }
      if (!password) password = saved.password;
      cloudProvider = saved.cloudProvider;
      if (caCertificate === undefined) caCertificate = saved.caCertificate;
    }

    const picked = await pickAgent(agent || null, type, cloudProvider);
    if (picked.error) return res.status(400).json({ success: false, message: picked.error });

    const result = await testConnection({
      type, host, port, username,
      password, database, connectionString, ssl, cloudProvider, caCertificate,
      agent: picked.value || null,
    });

    if (req.user?.id) {
      await logAuditTrail(
        null,
        req.user.id,
        'TEST_CONNECTION',
        `[${(type || 'DB').toUpperCase()}] Tested connection configuration for ${host || 'localhost'} - Status: ${result.success ? 'Success' : 'Failed'}`
      );
    }

    if (result.success) {
      res.status(200).json({ success: true, message: result.message });
    } else {
      res.status(400).json({ success: false, message: result.message });
    }
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── CONNECTION DELETE KARO ───────────────────────
exports.deleteConnection = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);

    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    // Sirf owner ya admin delete kar sakta hai
    if (connection.user.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Permission denied!' });
    }

    // Active connection close
    await closeConnection(req.params.id);
    await Connection.findByIdAndDelete(req.params.id);

    // Log to Audit Trail
    await logAuditTrail(
      connection._id,
      req.user.id,
      'DELETE_CONNECTION',
      `[${connection.type.toUpperCase()}] Removed/Deleted connection "${connection.name}"`
    );

    res.status(200).json({ success: true, message: 'Connection deleted successfully!' });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── DATABASE TABLES/COLLECTIONS DEKHO ───────────
exports.getDatabaseObjects = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const database = req.query.database || connection.database;
    const summaryOnly = req.query.summary === 'true';
    const exactCounts = req.query.exactCounts === 'true';
    const category = req.query.category || null;
    const objectCategories = ['tables', 'views', 'procedures', 'functions', 'triggers', 'indexes', 'constraints'];
    if (category && !objectCategories.includes(category)) {
      return res.status(400).json({ message: 'Invalid database object category.' });
    }
    const requestedTableLimit = Number.parseInt(req.query.tableLimit, 10);
    const tableLimit = Number.isFinite(requestedTableLimit) ? Math.min(Math.max(requestedTableLimit, 1), 1000) : 100;
    const requestedTableOffset = Number.parseInt(req.query.tableOffset, 10);
    const tableOffset = Number.isFinite(requestedTableOffset) ? Math.max(requestedTableOffset, 0) : 0;
    const { conn, type } = await getConnection(connection, database);

    let result = {
      tables: [],
      views: [],
      procedures: [],
      functions: [],
      triggers: [],
      indexes: [],
      constraints: [],
      collections: []
    };

    // MySQL, PostgreSQL and Oracle return the counts with their summary below; only MongoDB needs it here
    let totalTables = null;
    if (summaryOnly && type === 'mongodb') {
      try {
        // Collections only: views and MongoDB's own system.* collections are not counted
        const collections = await mongoCatalog.listCollections(conn.db(database || 'test'));
        totalTables = collections.filter((c) => c.type !== 'view' && !c.options?.viewOn && !c.name.startsWith('system.')).length;
      } catch (countError) {
        console.warn('Failed to count total tables:', countError.message);
      }
    }

    if (type === 'mysql') {
      let tables = [], views = [], procedures = [], functions = [], triggers = [], indexes = [], constraints = [];
      if (database) {
        // The dashboard initially needs names and cheap estimates only. Detailed
        // metadata can still be requested without summary=true.
        try {
          // Names first (MySQL 5.7 and MariaDB answer this without opening every table),
          // then sizes for just this page of tables
          const [nameRows] = await conn.execute(
            `SELECT TABLE_NAME FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
             ORDER BY TABLE_NAME
             LIMIT ${tableLimit} OFFSET ${tableOffset}`,
            [database]
          );
          const names = nameRows.map(r => r.TABLE_NAME);
          const sizes = new Map();
          if (names.length) {
            try {
              const [sizeRows] = await conn.query(
                `SELECT TABLE_NAME, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS sizeMB, TABLE_ROWS AS tableRows
                 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?)`,
                [database, names]
              );
              sizeRows.forEach(r => sizes.set(r.TABLE_NAME, r));
            } catch (sizeErr) {
              console.warn('MySQL table sizes skipped:', sizeErr.message);
            }
          }
          tables = names.map(name => ({
            [`Tables_in_${database}`]: name,
            name,
            sizeMB: parseFloat(sizes.get(name)?.sizeMB || 0.01),
            rows: Number(sizes.get(name)?.tableRows || 0)
          }));
        } catch (e) {
          console.warn('MySQL table list from information_schema failed, using SHOW FULL TABLES:', e.message);
          try {
            // SHOW TABLES has no LIMIT, so page the result here
            const [rows] = await conn.query('SHOW FULL TABLES WHERE Table_type = \'BASE TABLE\'');
            tables = rows.slice(tableOffset, tableOffset + tableLimit).map(r => ({ name: Object.values(r)[0] }));
          } catch (showErr) {
            console.warn('MySQL table list failed:', showErr.message);
            tables = [];
          }
        }

        if (summaryOnly) {
          const objectCounts = await getObjectCounts(conn, type, database);
          return res.status(200).json({
            success: true,
            type,
            result: { tables, views: [], procedures: [], functions: [], triggers: [], indexes: [], constraints: [], ...objectCounts },
            database,
            summary: true,
            tablesHasMore: tables.length === tableLimit,
            tableOffset
          });
        }

        // 2. Views
        try {
          const [viewRows] = await conn.execute(
            `SELECT TABLE_NAME AS name, VIEW_DEFINITION AS definition 
             FROM information_schema.VIEWS 
             WHERE TABLE_SCHEMA = ?`,
            [database]
          );
          views = viewRows.map(v => ({ name: v.name, definition: v.definition }));
        } catch (e) { views = []; }

        // 3. Stored Procedures
        try {
          const [procRows] = await conn.execute(
            `SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS definition, DATA_TYPE AS returnType, CREATED AS createdAt 
             FROM information_schema.ROUTINES 
             WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE'`,
            [database]
          );
          procedures = procRows.map(p => ({ name: p.name, definition: p.definition, returnType: p.returnType, createdAt: p.createdAt }));
        } catch (e) { procedures = []; }

        // 4. Functions
        try {
          const [funcRows] = await conn.execute(
            `SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS definition, DATA_TYPE AS returnType, CREATED AS createdAt 
             FROM information_schema.ROUTINES 
             WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION'`,
            [database]
          );
          functions = funcRows.map(f => ({ name: f.name, definition: f.definition, returnType: f.returnType, createdAt: f.createdAt }));
        } catch (e) { functions = []; }

        // 5. Triggers
        try {
          const [trigRows] = await conn.execute(
            `SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, EVENT_OBJECT_TABLE AS tableName, ACTION_STATEMENT AS statement 
             FROM information_schema.TRIGGERS 
             WHERE TRIGGER_SCHEMA = ?`,
            [database]
          );
          triggers = trigRows.map(t => ({ name: t.name, event: t.event, tableName: t.tableName, statement: t.statement }));
        } catch (e) { triggers = []; }

        // 6. Indexes
        try {
          const [idxRows] = await conn.execute(
            `SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, COLUMN_NAME AS columnName, NON_UNIQUE AS nonUnique, INDEX_TYPE AS indexType 
             FROM information_schema.STATISTICS 
             WHERE TABLE_SCHEMA = ? 
             ORDER BY TABLE_NAME, INDEX_NAME`,
            [database]
          );
          indexes = idxRows.map(i => ({ name: i.name, tableName: i.tableName, columnName: i.columnName, unique: i.nonUnique === 0, indexType: i.indexType }));
        } catch (e) { indexes = []; }

        // 7. Constraints
        try {
          const [constRows] = await conn.execute(
            `SELECT CONSTRAINT_NAME AS name, TABLE_NAME AS tableName, CONSTRAINT_TYPE AS constraintType 
             FROM information_schema.TABLE_CONSTRAINTS 
             WHERE TABLE_SCHEMA = ? 
             ORDER BY TABLE_NAME, CONSTRAINT_NAME`,
            [database]
          );
          constraints = constRows.map(c => ({ name: c.name, tableName: c.tableName, constraintType: c.constraintType }));
        } catch (e) { constraints = []; }
      } else {
        const [rows] = await conn.execute(`
          SELECT TABLE_NAME AS name
          FROM information_schema.TABLES
          WHERE TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')
            AND TABLE_TYPE = 'BASE TABLE'
          ORDER BY TABLE_NAME
          LIMIT ${tableLimit} OFFSET ${tableOffset}
        `);
        tables = rows.map(r => ({ name: r.name }));
      }
      result = {
        tables,
        views,
        procedures,
        functions,
        triggers,
        indexes,
        constraints,
        ...(summaryOnly ? { tablesHasMore: tables.length === tableLimit, tableOffset } : {})
      };
    }

    else if (type === 'postgresql') {
      let tables = [], views = [], procedures = [], functions = [], triggers = [], indexes = [], constraints = [];
      if (!category || category === 'tables') {
        try {
          // Sizes by oid: a schema this login cannot use must not empty the whole list
          const tablesRes = { rows: await pgCatalog.listTables(conn, { limit: tableLimit, offset: tableOffset, order: 'name' }) };

          tables = await Promise.all(
            tablesRes.rows.map(async (r) => {
              const schema = r.table_schema || 'public';
              const tableName = r.table_name;
              const displayName = schema === 'public' ? tableName : `${schema}.${tableName}`;
              const formattedTable = `"${schema}"."${tableName}"`;
              let rowCount = Math.max(0, Math.round(parseFloat(r.row_estimate || 0)));

              if (exactCounts) {
                try {
                  const cntRes = await conn.query(`SELECT COUNT(*) FROM ${formattedTable}`);
                  rowCount = parseInt(cntRes.rows[0]?.count || rowCount);
                } catch (e) {}
              }

              const sizeBytes = parseInt(r.size_bytes || 0);
              const sizeMB = parseFloat((sizeBytes / 1024 / 1024).toFixed(4));

              return {
                name: displayName,
                table_name: displayName,
                table: displayName,
                schema,
                rows: rowCount,
                sizeMB,
                sizeBytes
              };
            })
          );
        } catch (e) {
          console.warn('PostgreSQL table list failed:', e.message);
          tables = [];
        }
      }

      if (summaryOnly) {
        const objectCounts = await getObjectCounts(conn, type, database);
        return res.status(200).json({
          success: true,
          type,
          result: { tables, views: [], procedures: [], functions: [], triggers: [], indexes: [], constraints: [], ...objectCounts },
          database,
          summary: true,
          tablesHasMore: tables.length === tableLimit,
          tableOffset
        });
      }

      // Views + Materialized Views
      if (!category || category === 'views') try {
        const viewsRes = await conn.query(`
          SELECT viewname AS name, schemaname AS schema, definition
          FROM pg_views
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY viewname
        `);
        const materializedViewsRes = await conn.query(`
          SELECT schemaname AS schema, matviewname AS name, definition
          FROM pg_matviews
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY matviewname
        `);

        const standardViews = viewsRes.rows.map(v => ({
          name: v.schema === 'public' ? v.name : `${v.schema}.${v.name}`,
          schema: v.schema,
          definition: v.definition,
          type: 'VIEW',
          isMaterialized: false
        }));
        const materializedViews = materializedViewsRes.rows.map(v => ({
          name: v.schema === 'public' ? v.name : `${v.schema}.${v.name}`,
          schema: v.schema,
          definition: v.definition,
          type: 'MATERIALIZED VIEW',
          isMaterialized: true
        }));
        views = mergeViews(standardViews, materializedViews);
      } catch (e) { views = []; }

      // Procedures
      if (!category || category === 'procedures') try {
        const procRes = await conn.query(`
          SELECT p.proname AS name, n.nspname AS schema, pg_get_functiondef(p.oid) AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE ${await pgCatalog.routineFilter(conn, 'procedure')} AND ${pgCatalog.USER_SCHEMAS}
          ORDER BY p.proname
        `);
        procedures = procRes.rows.map(p => ({ name: p.schema === 'public' ? p.name : `${p.schema}.${p.name}`, schema: p.schema, definition: p.definition }));
      } catch (e) { procedures = []; }

      // Functions
      if (!category || category === 'functions') try {
        const funcRes = await conn.query(`
          SELECT p.proname AS name, n.nspname AS schema, pg_get_function_result(p.oid) AS return_type, pg_get_functiondef(p.oid) AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE ${await pgCatalog.routineFilter(conn, 'function')} AND ${pgCatalog.USER_SCHEMAS}
          ORDER BY p.proname
        `);
        functions = funcRes.rows.map(f => ({ name: f.schema === 'public' ? f.name : `${f.schema}.${f.name}`, schema: f.schema, returnType: f.return_type, definition: f.definition }));
      } catch (e) { functions = []; }

      // Triggers
      if (!category || category === 'triggers') try {
        const trigRows = await pgCatalog.listTriggers(conn);
        triggers = trigRows.map(t => ({ name: t.name, event: t.event, tableName: t.schema === 'public' ? t.table_name : `${t.schema}.${t.table_name}`, statement: t.statement }));
      } catch (e) { triggers = []; }

      // Indexes
      if (!category || category === 'indexes') try {
        const idxRes = await conn.query(`
          SELECT indexname AS name, tablename AS table_name, schemaname AS schema, indexdef AS definition
          FROM pg_indexes
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY tablename, indexname
        `);
        indexes = idxRes.rows.map(i => ({ name: i.name, tableName: i.schema === 'public' ? i.table_name : `${i.schema}.${i.table_name}`, definition: i.definition }));
      } catch (e) { indexes = []; }

      // Constraints
      if (!category || category === 'constraints') try {
        const constRes = { rows: await pgCatalog.listConstraints(conn) };
        constraints = constRes.rows.map(c => ({ name: c.name, tableName: c.schema === 'public' ? c.table_name : `${c.schema}.${c.table_name}`, constraintType: c.constraint_type }));
      } catch (e) { constraints = []; }

      result = { tables, views, procedures, functions, triggers, indexes, constraints };
    }

    else if (type === 'mongodb') {
      const db = conn.db(database || 'test');
      // The listCollections cursor has no skip()/limit() in driver v7, so page the list here
      // MongoDB's own system.* collections (such as system.views) are not user data
      const allCollections = (await mongoCatalog.listCollections(db)).filter((c) => !c.name.startsWith('system.'));
      const collectionsRaw = allCollections.slice(tableOffset, tableOffset + tableLimit);
      
      const collections = [];
      const views = [];
      const indexes = [];
      const constraints = [];

      for (const col of collectionsRaw) {
        const isView = col.type === 'view' || !!col.options?.viewOn;
        if (isView) {
          views.push({
            name: col.name,
            viewOn: col.options?.viewOn || '',
            pipeline: col.options?.pipeline ? JSON.stringify(col.options.pipeline, null, 2) : ''
          });
        } else {
          if (summaryOnly) {
            collections.push({ name: col.name });
            continue;
          }

          try {
            const stats = await db.collection(col.name).stats();
            collections.push({
              name: col.name,
              sizeMB: parseFloat((stats.size / 1024 / 1024).toFixed(2)) || 0.01,
              count: stats.count || 0
            });
          } catch (e) {
            collections.push({ name: col.name, sizeMB: 0.01 });
          }

          // Fetch MongoDB Collection Indexes
          try {
            const colIdxs = await db.collection(col.name).indexes();
            colIdxs.forEach(idx => {
              indexes.push({
                name: idx.name,
                tableName: col.name,
                key: JSON.stringify(idx.key),
                unique: !!idx.unique
              });
            });
          } catch (e) {}

          // Fetch MongoDB $jsonSchema Validator Constraints
          if (col.options?.validator) {
            constraints.push({
              name: `${col.name}_validator`,
              tableName: col.name,
              constraintType: '$jsonSchema Validation Rule',
              rule: JSON.stringify(col.options.validator, null, 2)
            });
          }
        }
      }
      result = {
        collections,
        tables: collections,
        views,
        procedures: [],
        functions: [],
        triggers: [],
        indexes,
        constraints,
        ...(summaryOnly ? { totalTables } : {}),
        ...(summaryOnly ? { tablesHasMore: collections.length === tableLimit, tableOffset } : {})
      };
    }

    else if (type === 'oracle') {
      let tables = [], views = [], procedures = [], functions = [], triggers = [], indexes = [], constraints = [];
      try {
        // ROWNUM paging also works on Oracle 11g; rows are the statistics estimate
        const rows = await oracleCatalog.listTables(conn, { limit: tableLimit, offset: tableOffset, order: 'name', withSizes: false });
        tables = rows.map(row => ({ table_name: row.tableName, name: row.tableName, sizeMB: null, rows: row.numRows ?? undefined }));
      } catch (e) {
        console.warn('Oracle table list failed:', e.message);
      }

      if (summaryOnly) {
        const objectCounts = await getObjectCounts(conn, type, database);
        return res.status(200).json({
          success: true,
          type,
          result: { tables, views: [], procedures: [], functions: [], triggers: [], indexes: [], constraints: [], ...objectCounts },
          database,
          summary: true,
          tablesHasMore: tables.length === tableLimit,
          tableOffset
        });
      }

      try {
        const v = await conn.execute(`SELECT view_name FROM user_views ORDER BY view_name`);
        views = v.rows.map(row => ({ name: row.VIEW_NAME || row.view_name || Object.values(row)[0] }));
      } catch (e) {}

      try {
        const p = await conn.execute(`SELECT object_name FROM user_objects WHERE object_type = 'PROCEDURE' ORDER BY object_name`);
        procedures = p.rows.map(row => ({ name: row.OBJECT_NAME || row.object_name || Object.values(row)[0] }));
      } catch (e) {}

      try {
        const f = await conn.execute(`SELECT object_name FROM user_objects WHERE object_type = 'FUNCTION' ORDER BY object_name`);
        functions = f.rows.map(row => ({ name: row.OBJECT_NAME || row.object_name || Object.values(row)[0] }));
      } catch (e) {}

      try {
        const t = await conn.execute(`SELECT trigger_name, table_name, triggering_event FROM user_triggers WHERE trigger_name NOT LIKE 'BIN$%' AND (table_name IS NULL OR table_name NOT LIKE 'BIN$%') ORDER BY trigger_name`);
        triggers = t.rows.map(row => ({ name: row.TRIGGER_NAME || row.trigger_name || Object.values(row)[0], tableName: row.TABLE_NAME || row.table_name, event: row.TRIGGERING_EVENT || row.triggering_event }));
      } catch (e) {}

      try {
        const i = await conn.execute(`SELECT index_name, table_name, index_type FROM user_indexes WHERE index_name NOT LIKE 'BIN$%' AND table_name NOT LIKE 'BIN$%' ORDER BY table_name, index_name`);
        indexes = i.rows.map(row => ({ name: row.INDEX_NAME || row.index_name || Object.values(row)[0], tableName: row.TABLE_NAME || row.table_name }));
      } catch (e) {}

      try {
        const c = await conn.execute(`SELECT constraint_name, table_name, constraint_type FROM user_constraints WHERE table_name NOT LIKE 'BIN$%' ORDER BY table_name, constraint_name`);
        constraints = c.rows.map(row => ({ name: row.CONSTRAINT_NAME || row.constraint_name || Object.values(row)[0], tableName: row.TABLE_NAME || row.table_name, constraintType: row.CONSTRAINT_TYPE || row.constraint_type }));
      } catch (e) {}

      result = { tables, views, procedures, functions, triggers, indexes, constraints };
    }

    res.status(200).json({ success: true, type, result, database });
  } catch (err) {
    console.error('getDatabaseObjects failed:', err);
    sendConnectionError(res, err);
  }
};

// ─── TABLE/COLLECTION DATA DEKHO ─────────────────
exports.getTableData = async (req, res) => {
  try {
    const { id, tableName } = req.params;
    const { limit, offset } = parseTablePagination(req.query);
    const connection = await Connection.findById(id);

    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const database = req.query.database || connection.database;
    const { conn, type } = await getConnection(connection, database);
    let rows = [], columns = [], pagination;

    if (type === 'mysql') {
      if (!database) {
        return res.status(400).json({ message: 'Please select a database first!' });
      }

      const [tableRows] = await conn.execute(
        `SELECT * FROM ${quoteMySqlIdentifier(database)}.${quoteMySqlIdentifier(tableName)} LIMIT ${limit + 1} OFFSET ${offset}`
      );
      const [cols] = await conn.execute(
        `SHOW COLUMNS FROM ${quoteMySqlIdentifier(database)}.${quoteMySqlIdentifier(tableName)}`
      );
      const page = buildTablePage(tableRows, limit, offset);
      rows = page.rows;
      pagination = page.pagination;
      columns = cols;
    }

    else if (type === 'postgresql') {
      const formattedTable = quoteQualifiedSqlIdentifier(tableName);

      const result = await conn.query(
        `SELECT * FROM ${formattedTable} LIMIT $1 OFFSET $2`,
        [limit + 1, offset]
      );
      const page = buildTablePage(result.rows, limit, offset);
      rows = page.rows;
      pagination = page.pagination;
      columns = result.fields.map(f => ({ Field: f.name, Type: f.dataTypeID }));
    }

    else if (type === 'mongodb') {
      const db = conn.db(database || connection.database || 'test');
      const tableRows = await db.collection(tableName).find({}).sort({ _id: 1 }).skip(offset).limit(limit + 1).toArray();
      const page = buildTablePage(tableRows, limit, offset);
      rows = page.rows;
      pagination = page.pagination;
    }

    else if (type === 'oracle') {
      const formattedTable = quoteQualifiedSqlIdentifier(tableName);
      const endRow = offset + limit + 1;
      const r = await conn.execute(
        `SELECT * FROM (
          SELECT page_source.*, ROWNUM AS "__DBM_PAGE_ROWNUM"
          FROM (SELECT * FROM ${formattedTable}) page_source
          WHERE ROWNUM <= :endRow
        )
        WHERE "__DBM_PAGE_ROWNUM" > :offset`,
        { endRow, offset }
      );
      const rowNumberColumn = '__DBM_PAGE_ROWNUM';
      const page = buildTablePage(r.rows || [], limit, offset);
      rows = page.rows.map(({ [rowNumberColumn]: _rowNumber, ...row }) => row);
      columns = r.metaData
        ? r.metaData
          .filter(col => col.name !== rowNumberColumn)
          .map(col => ({ Field: col.name, Type: 'OracleType' }))
        : [];
      res.status(200).json({ success: true, type, rows, columns, pagination: page.pagination });
      return;
    }

    res.status(200).json({ success: true, type, rows, columns, pagination });
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message || 'Error', error: err.message });
  }
};

exports.getTableDDL = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) return res.status(404).json({ message: 'Connection not found!' });
    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const database = req.query.database || connection.database;
    const tableName = String(req.params.tableName || '');
    if (!tableName.trim()) return res.status(400).json({ message: 'A table name is required.' });
    const { conn, type } = await getConnection(connection, database);
    let ddl;

    if (type === 'mysql') {
      if (!database) return res.status(400).json({ message: 'Please select a database first!' });
      const quote = (identifier) => `\`${String(identifier).replace(/`/g, '``')}\``;
      const [rows] = await conn.query(`SHOW CREATE TABLE ${quote(database)}.${quote(tableName)}`);
      if (!rows.length) return res.status(404).json({ message: 'Table not found or its DDL is not available.' });
      ddl = rows[0]['Create Table'] || rows[0]['Create View'];
    } else if (type === 'postgresql') {
      const separator = tableName.indexOf('.');
      const schema = separator > 0 ? tableName.slice(0, separator) : 'public';
      const name = separator > 0 ? tableName.slice(separator + 1) : tableName;
      const columnsResult = await conn.query(`
        SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
               a.attnotnull AS not_null, a.attidentity AS identity_kind,
               a.attgenerated AS generated_kind,
               pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expression
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
        LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
      `, [schema, name]);
      if (columnsResult.rows.length === 0) {
        return res.status(404).json({ message: 'Table not found or its DDL is not available.' });
      }

      const quote = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;
      const tableRef = `${quote(schema)}.${quote(name)}`;
      const columnDefinitions = columnsResult.rows.map((column) => {
        let definition = `${quote(column.column_name)} ${column.data_type}`;
        if (column.identity_kind === 'a') definition += ' GENERATED ALWAYS AS IDENTITY';
        else if (column.identity_kind === 'd') definition += ' GENERATED BY DEFAULT AS IDENTITY';
        else if (column.generated_kind) {
          definition += ` GENERATED ALWAYS AS (${column.default_expression}) STORED`;
        } else if (column.default_expression !== null) {
          definition += ` DEFAULT ${column.default_expression}`;
        }
        if (column.not_null) definition += ' NOT NULL';
        return definition;
      });

      const constraintsResult = await conn.query(`
        SELECT con.conname AS name, pg_catalog.pg_get_constraintdef(con.oid, true) AS definition
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2
        ORDER BY con.conindid
      `, [schema, name]);
      constraintsResult.rows.forEach((constraint) => {
        columnDefinitions.push(`CONSTRAINT ${quote(constraint.name)} ${constraint.definition}`);
      });

      ddl = `CREATE TABLE ${tableRef} (\n  ${columnDefinitions.join(',\n  ')}\n);`;
      const indexesResult = await conn.query(`
        SELECT i.indexdef
        FROM pg_catalog.pg_indexes i
        WHERE i.schemaname = $1 AND i.tablename = $2
          AND NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_constraint con
            JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_catalog.pg_class idx ON idx.oid = con.conindid
            WHERE n.nspname = $1 AND c.relname = $2 AND idx.relname = i.indexname
          )
        ORDER BY i.indexname
      `, [schema, name]);
      if (indexesResult.rows.length) {
        ddl += `\n\n${indexesResult.rows.map((index) => `${index.indexdef};`).join('\n')}`;
      }
    } else if (type === 'oracle') {
      const result = await conn.execute(
        `SELECT DBMS_METADATA.GET_DDL('TABLE', :tableName, :owner) AS DDL FROM DUAL`,
        { tableName: tableName.split('.').pop().replace(/"/g, '').toUpperCase(), owner: String(connection.username).toUpperCase() }
      );
      const row = result.rows?.[0];
      ddl = row && (row.DDL || row.ddl || Object.values(row)[0]);
      if (!ddl) return res.status(404).json({ message: 'Table not found or its DDL is not available.' });
      if (typeof ddl !== 'string') ddl = await ddl.getData();
    } else {
      return res.status(400).json({ message: 'MongoDB collections do not have SQL CREATE TABLE DDL.' });
    }

    return res.status(200).json({ success: true, ddl });
  } catch (err) {
    console.error('getTableDDL failed:', err.message);
    return res.status(500).json({ message: 'Could not fetch table DDL.', error: err.message });
  }
};

// Helper to strip client-side DELIMITER commands and clean trailing delimiters
const sanitizeQuery = (sql) => {
  if (!sql) return '';
  const matches = [...sql.matchAll(/^\s*DELIMITER\s+(\S+)/gim)];
  let cleaned = sql.replace(/^\s*DELIMITER\s+\S+/gim, '');
  matches.forEach(m => {
    const delim = m[1];
    if (delim && delim !== ';') {
      const escapedDelim = delim.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      const delimRegex = new RegExp(escapedDelim + '\\s*$', 'gm');
      cleaned = cleaned.replace(delimRegex, ';');
    }
  });
  cleaned = cleaned.replace(/;+\s*$/, ';');
  return cleaned.trim();
};

// ─── QUERY RUN KARO ───────────────────────────────
exports.runQuery = async (req, res) => {
  let executionHandle;
  try {
    const queryTimeoutSeconds = getQueryTimeoutSeconds(Boolean(req.backgroundQuery));
    const queryTimeoutMs = queryTimeoutSeconds * 1000;
    const { id } = req.params;
    const { query: rawQuery } = req.body;
    const query = sanitizeQuery(rawQuery);
    if (!query) {
      return res.status(400).json({ message: 'Query string cannot be empty after sanitization.' });
    }
    const connection = await Connection.findById(id);

    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    // Read User role query validation
    const { validateQueryPermissions } = require('../utils/readOnlyQueryValidator');
    const database = req.body?.database || req.query?.database || connection.database;
    const validation = validateQueryPermissions(
      query,
      req.user,
      connection.type,
      database,
      connection._id,
      req.backgroundQueryAccessMode || connection.accessMode || 'readwrite'
    );
    if (!validation.isAllowed) {
      return res.status(403).json({ message: validation.error });
    }

    // Engine-level syntax validation
    const cleanQ = query.trim();
    const isMongoCmd = /^db\.[a-zA-Z0-9_-]+|\{.*"find":/i.test(cleanQ);
    const isStrictSQLCmd = /^\s*(SELECT|INSERT\s+INTO|UPDATE\s+[`"']?\w+[`"']?\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(cleanQ);

    if (connection.type === 'mongodb' && isStrictSQLCmd) {
      return res.status(400).json({
        message: "❌ Engine Mismatch Error: MongoDB connection active! Standard SQL queries (SELECT/INSERT INTO/UPDATE/DELETE) cannot be executed on MongoDB. Please write MongoDB MQL syntax (e.g., db.users.find({}))."
      });
    }

    if (connection.type !== 'mongodb' && isMongoCmd) {
      const engineName = connection.type === 'mysql' ? 'MySQL' : connection.type === 'postgresql' ? 'PostgreSQL' : connection.type === 'oracle' ? 'Oracle' : 'SQL';
      return res.status(400).json({
        message: `❌ Engine Mismatch Error: ${engineName} connection active! MongoDB MQL commands (db.collection...) cannot be executed on ${engineName}. Please write valid ${engineName} SQL queries.`
      });
    }

    const { conn, type } = await getConnection(connection, database);
    executionHandle = registerQueryExecution(req.body.queryExecutionId, req.user.id, id);
    const startTime = Date.now();
    let results = [];
    let resultsTruncated = false;

    const upperQuery = query ? query.toUpperCase() : '';
    const isStoredProcedureDDL =
      (upperQuery.includes('CREATE') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('ALTER') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('DROP') && upperQuery.includes('PROCEDURE'));

    if (type === 'mysql') {
      const preparedQuery = addMysqlDefaultRowLimit(query);
      const mysqlConn = await conn.getConnection();
      try {
        if (database) await mysqlConn.query(`USE \`${database}\``);
        const queryPromise = mysqlConn.query({
          sql: preparedQuery.query,
          timeout: queryTimeoutMs,
        });
        executionHandle?.setCancel(async () => {
          if (!Number.isInteger(mysqlConn.threadId)) throw new Error('Could not identify the active MySQL session.');
          await conn.query(`KILL QUERY ${mysqlConn.threadId}`);
          return true;
        });
        const [rows] = await queryPromise;
        const bounded = limitEditorResults(rows, preparedQuery.limited);
        results = bounded.results;
        resultsTruncated = bounded.truncated;
      } finally {
        mysqlConn.release();
      }
    }

    else if (type === 'postgresql') {
      // With a time limit, so one heavy query cannot keep a shared connection busy
      const queryResult = await runPgEditorQueryDetailed(conn, query, {
        timeoutSeconds: queryTimeoutSeconds,
        onCancel: (cancel) => executionHandle?.setCancel(cancel),
      });
      results = queryResult.results;
      resultsTruncated = queryResult.truncated;
    }

    else if (type === 'mongodb') {
      const mongoDb = conn.db(database || connection.database || 'test');
      const mongoAbortController = new AbortController();
      executionHandle?.setCancel(() => {
        mongoAbortController.abort(new Error('Query cancelled by user.'));
        return true;
      });
      const mongoReadOptions = {
        maxTimeMS: queryTimeoutMs,
        signal: mongoAbortController.signal,
      };
      const clean = query.replace(/;+\s*$/, '').trim();
      const upper = clean.toUpperCase();

      const sanitizeMongoDoc = (doc) => {
        if (!doc || typeof doc !== 'object') return doc;
        const clone = {};
        for (const [key, value] of Object.entries(doc)) {
          if (value && typeof value === 'object') {
            if (value._bsontype === 'ObjectID' || value.constructor?.name === 'ObjectId') {
              clone[key] = value.toString();
            } else if (value instanceof Date) {
              clone[key] = value.toISOString();
            } else {
              clone[key] = JSON.stringify(value);
            }
          } else {
            clone[key] = value;
          }
        }
        return clone;
      };
      const sanitizeMongoRows = (docs, checkForMore = true) => {
        if (checkForMore && docs.length > MAX_RESULT_ROWS) {
          resultsTruncated = true;
          docs = docs.slice(0, MAX_RESULT_ROWS);
        }
        return docs.map(doc => sanitizeMongoDoc(doc));
      };

      if (upper === 'SHOW TABLES' || upper === 'SHOW COLLECTIONS') {
        const collections = await mongoDb.listCollections().toArray();
        results = collections.map(c => ({ collection_name: c.name, type: c.type || 'collection' }));
      } else if (upper.startsWith('SELECT')) {
        const fromMatch = clean.match(/FROM\s+[`"']?([a-zA-Z0-9_-]+)[`"']?/i);
        if (!fromMatch) {
          throw new Error("MongoDB SQL syntax error: Missing 'FROM <collection_name>'. Example: SELECT * FROM users;");
        }
        const collectionName = fromMatch[1];
        let limit = MAX_RESULT_ROWS + 1;
        const limitMatch = clean.match(/LIMIT\s+(\d+)/i);
        const explicitLimit = Boolean(limitMatch);
        if (limitMatch) limit = parseInt(limitMatch[1], 10);

        let filter = {};
        const whereMatch = clean.match(/WHERE\s+([\s\S]+?)(?:\s+LIMIT|\s*$)/i);
        if (whereMatch) {
          const whereClause = whereMatch[1].trim();
          const eqMatch = whereClause.match(/^([a-zA-Z0-9_.]+)\s*=\s*['"]?([^'"]+)['"]?$/);
          if (eqMatch) {
            let val = eqMatch[2];
            if (!isNaN(val)) val = Number(val);
            else if (val.toLowerCase() === 'true') val = true;
            else if (val.toLowerCase() === 'false') val = false;
            filter = { [eqMatch[1]]: val };
          } else if (whereClause.startsWith('{') && whereClause.endsWith('}')) {
            try { filter = JSON.parse(whereClause); } catch (e) {}
          }
        }

        const docs = await mongoDb.collection(collectionName).find(filter, mongoReadOptions).limit(limit).toArray();
        results = sanitizeMongoRows(docs, !explicitLimit);
      } else {
        const shellMatch = clean.match(/^db\.(?:getCollection\(['"]([^'"]+)['"]\)|([a-zA-Z0-9_-]+))\.(find|findOne|countDocuments|count|aggregate|insertOne|insertMany|updateOne|updateMany|deleteOne|deleteMany)\(([\s\S]*?)\)(?:\.limit\((\d+)\))?$/);
        if (shellMatch) {
          const collectionName = shellMatch[1] || shellMatch[2];
          const method = shellMatch[3];
          const argsStr = shellMatch[4].trim();
          const shellLimit = shellMatch[5] ? parseInt(shellMatch[5], 10) : null;
          const hasShellLimit = shellLimit !== null && shellLimit > 0;

          let args = [];
          if (argsStr) {
            try {
              args = JSON.parse(`[${argsStr}]`);
            } catch (e) {
              try {
                const evalFriendly = argsStr.replace(/([a-zA-Z0-9_]+)\s*:/g, '"$1":').replace(/'/g, '"');
                args = JSON.parse(`[${evalFriendly}]`);
              } catch (e2) {
                args = [{}];
              }
            }
          }

          if (method === 'find') {
            const docs = await mongoDb.collection(collectionName)
              .find(args[0] || {}, mongoReadOptions)
              .limit(hasShellLimit ? shellLimit : MAX_RESULT_ROWS + 1)
              .toArray();
            results = sanitizeMongoRows(docs, !hasShellLimit);
          } else if (method === 'findOne') {
            const doc = await mongoDb.collection(collectionName).findOne(args[0] || {}, mongoReadOptions);
            results = doc ? [sanitizeMongoDoc(doc)] : [];
          } else if (method === 'count' || method === 'countDocuments') {
            const count = await mongoDb.collection(collectionName).countDocuments(args[0] || {}, mongoReadOptions);
            results = [{ total_count: count }];
          } else if (method === 'aggregate') {
            const pipeline = args[0] || [];
            const hasExplicitLimit = Array.isArray(pipeline)
              && pipeline.some(stage => stage && Object.prototype.hasOwnProperty.call(stage, '$limit'));
            const boundedPipeline = hasExplicitLimit
              ? pipeline
              : (Array.isArray(pipeline) ? [...pipeline, { $limit: MAX_RESULT_ROWS + 1 }] : pipeline);
            const docs = await mongoDb.collection(collectionName).aggregate(boundedPipeline, mongoReadOptions).toArray();
            results = sanitizeMongoRows(docs, !hasExplicitLimit);
          } else {
            const writeResult = await mongoDb.collection(collectionName)[method](...args);
            results = { affectedRows: writeResult.modifiedCount || writeResult.deletedCount || (writeResult.insertedId || writeResult.insertedCount ? 1 : 0), result: writeResult };
          }
        } else if (clean.startsWith('{') && clean.endsWith('}')) {
          const filter = JSON.parse(clean);
          const collections = await mongoDb.listCollections({}, mongoReadOptions).toArray();
          const targetCollection = collections[0]?.name || 'users';
          const docs = await mongoDb.collection(targetCollection).find(filter, mongoReadOptions).limit(MAX_RESULT_ROWS + 1).toArray();
          results = sanitizeMongoRows(docs);
        } else {
          const docs = await mongoDb.collection(clean).find({}, mongoReadOptions).limit(MAX_RESULT_ROWS + 1).toArray();
          results = sanitizeMongoRows(docs);
        }
      }
    }

    else if (type === 'oracle') {
      const statements = splitOracleStatements(query);
      if (statements.length === 0) {
        throw new Error('Oracle query does not contain an executable statement.');
      }

      let totalRowsAffected = 0;
      let lastResult;
      const readQuery = /^(SELECT|WITH)\b/i.test(query.trim());
      const hasExplicitLimit = /\b(?:FETCH\s+(?:FIRST|NEXT)|ROWNUM)\b/i.test(query);
      const maxRows = readQuery && !hasExplicitLimit ? MAX_RESULT_ROWS + 1 : undefined;
      const previousCallTimeout = conn.callTimeout;
      conn.callTimeout = queryTimeoutMs;

      try {
        for (const statement of statements) {
          executionHandle?.setCancel(async () => {
            await conn.break();
            return true;
          });
          lastResult = await conn.execute(statement, [], {
            autoCommit: true,
            ...(maxRows ? { maxRows } : {}),
          });
          totalRowsAffected += lastResult.rowsAffected || 0;
        }
      } finally {
        conn.callTimeout = previousCallTimeout;
      }

      results = lastResult?.rows || { success: true, rowsAffected: totalRowsAffected };
      if (Array.isArray(results) && readQuery && !hasExplicitLimit && results.length > MAX_RESULT_ROWS) {
        resultsTruncated = true;
        results = results.slice(0, MAX_RESULT_ROWS);
      }
      if (!lastResult?.rows) {
        results.affectedRows = totalRowsAffected;
      }
    }

    const executionTime = Date.now() - startTime;

    // Save history (rowsAffected calculation)
    let rowsAffected = 0;
    if (Array.isArray(results)) rowsAffected = results.length;
    else if (results && typeof results.affectedRows === 'number') rowsAffected = results.affectedRows;
    try {
      await saveHistory(req.user.id, query, 'success', rowsAffected, executionTime, null, id, database);
    } catch (e) {
      console.error('History save error:', e.message);
    }

    // Save to System AuditLog with specific Action classification
    try {
      const AuditLog = require('../models/auditLogModel');
      const targetDb = (database || connection.database || 'default').toUpperCase();
      const cleanQ = query.replace(/\/\*.*?\*\//g, '').trim();
      const upperQ = cleanQ.toUpperCase();
      let auditAction = 'RUN_QUERY';

      if (upperQ.startsWith('INSERT')) {
        auditAction = 'INSERT_DATA';
      } else if (upperQ.startsWith('UPDATE')) {
        auditAction = 'UPDATE_DATA';
      } else if (upperQ.startsWith('DELETE') || upperQ.startsWith('TRUNCATE')) {
        auditAction = 'DELETE_DATA';
      } else if (upperQ.startsWith('CREATE TABLE')) {
        auditAction = 'CREATE_TABLE';
      } else if (upperQ.startsWith('ALTER TABLE')) {
        auditAction = 'ALTER_TABLE';
      } else if (upperQ.startsWith('DROP TABLE')) {
        auditAction = 'DROP_TABLE';
      } else if (upperQ.startsWith('CREATE DATABASE') || upperQ.startsWith('CREATE SCHEMA')) {
        auditAction = 'CREATE_DATABASE';
      } else if (upperQ.startsWith('ALTER DATABASE') || upperQ.startsWith('ALTER SCHEMA')) {
        auditAction = 'ALTER_DATABASE';
      } else if (upperQ.startsWith('DROP DATABASE') || upperQ.startsWith('DROP SCHEMA')) {
        auditAction = 'DROP_DATABASE';
      }

      await AuditLog.create({
        connection: id,
        user: req.user.id,
        action: auditAction,
        details: `[${targetDb}] (${executionTime}ms, ${rowsAffected} rows): ${query.substring(0, 400)}`
      });
    } catch (auditErr) {
      console.error('AuditLog creation error for RUN_QUERY:', auditErr.message);
    }

    // Check and save slow query if threshold exceeded
    try {
      const { saveSlowQuery } = require('./slowQueryController');
      await saveSlowQuery(id, req.user.id, query, executionTime, rowsAffected, req.app.get('io'));
    } catch (sqErr) {
      console.error('Slow query check error:', sqErr.message);
    }

    // Writes run here show in the change log monitor with the person who ran them
    try {
      await recordAppChange({ connection, statement: query, database, userId: req.user.id, io: req.app.get('io') });
    } catch (changeErr) {
      console.error('Failed to record query editor change:', changeErr.message);
    }

    // Stored procedure audit check and log
    if (isStoredProcedureDDL) {
      try {
        const { logProcedureAudit } = require('./queryHistoryController');
        await logProcedureAudit(
          req.user.id,
          query,
          id,
          req.ip || req.socket.remoteAddress,
          database
        );
      } catch (logErr) {
        console.error('Procedure audit logging failed:', logErr.message);
      }
    }
    
    // Slow query check karo — 100ms se zyada?
    try {
      const { saveSlowQuery } = require('./slowQueryController');
      await saveSlowQuery(id, req.user.id, query, executionTime, rowsAffected, req.app.get('io'));
    } catch (slowQueryErr) {
      console.error('Failed to log slow query:', slowQueryErr.message);
    }

    res.status(200).json({ success: true, results, executionTime, truncated: resultsTruncated });
  } catch (err) {
    // Save failed history
    try {
      await saveHistory(req.user.id, req.body.query || '', 'failed', 0, 0, err.message, req.params.id, req.query.database || null);
    } catch (e) {
      console.error('History save error:', e.message);
    }
    // Why it failed and what to do, in plain words, next to the database's own message
    let described = { reason: null, hint: null };
    let suggestion = null;
    try {
      const connection = await Connection.findById(req.params.id);
      described = describeQueryError(err, {
        type: connection?.type,
        host: connection?.host,
        port: connection?.port,
        query: sanitizeQuery(req.body.query || ''),
        connectSeconds: CONNECT_TIMEOUT_MS / 1000,
      });
      // PostgreSQL: a table or column typed without quotes whose real name has capital letters
      if (['42P01', '42703'].includes(err.code) && connection?.type === 'postgresql') {
        const database = req.body?.database || req.query?.database || connection.database;
        const { conn } = await getConnection(connection, database);
        suggestion = await pgCatalog.caseSuggestion(conn, sanitizeQuery(req.body.query || ''), err);
      }
    } catch (hintErr) {
      console.warn('Could not explain the query error:', hintErr.message);
    }
    res.status(400).json({
      message: err.message || 'Query execution failed',
      error: err.message || 'Query execution failed',
      ...(described.reason ? { reason: described.reason } : {}),
      ...(suggestion
        ? { hint: suggestion.hint, suggestedQuery: suggestion.suggestedQuery }
        : described.hint ? { hint: described.hint } : {}),
    });
  } finally {
    executionHandle?.finish();
  }
};

// ─── DATABASE STATS ───────────────────────────────
exports.getDatabaseStats = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const database = req.query.database || connection.database;
    const { conn, type } = await getConnection(connection, database);
    const stats = await collectDatabaseStats(conn, type, database);

    // Compare with history for the Overview cards, then remember these numbers
    try {
      stats.trends = await getStatsTrends({ connectionId: connection._id, database: stats.database });
      await recordStatsSnapshot({ connectionId: connection._id, database: stats.database, stats });
    } catch (historyErr) {
      console.warn('Stats history unavailable:', historyErr.message);
    }

    res.status(200).json({ success: true, stats });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── TOTAL SIZE OF A CONNECTION (all its databases) ───────────
exports.getConnectionSize = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Connection not found!' });
    const connection = await Connection.findById(req.params.id);
    if (!connection) return res.status(404).json({ message: 'Connection not found!' });
    if (!checkAccess(connection, req.user)) return res.status(403).json({ message: 'You do not have access to this connection!' });

    // People limited to some databases of a shared connection only see those in the total
    let allowed = null;
    if (req.user.role !== 'admin') {
      const User = require('../models/userModel');
      const currentUser = await User.findById(req.user.id).select('allowedConnections');
      const entry = currentUser?.allowedConnections?.find((ac) => ac.connectionId && ac.connectionId.toString() === req.params.id);
      if (entry && Array.isArray(entry.databases) && entry.databases.length > 0 && !entry.databases.includes('*')) allowed = entry.databases;
    }

    // A connection that just failed is not tried again for a minute, so lists stay quick
    const failure = recentSizeFailures.get(String(connection._id));
    if (failure && Date.now() - failure.at < 60 * 1000) return sendConnectionError(res, failure.err);

    try {
      const { conn, type } = await getConnection(connection);
      const { connectionSize } = require('../utils/connectionSize');
      recentSizeFailures.delete(String(connection._id));
      return res.status(200).json({ success: true, ...(await connectionSize(conn, type, connection, allowed)) });
    } catch (err) {
      recentSizeFailures.set(String(connection._id), { at: Date.now(), err });
      throw err;
    }
  } catch (err) {
    console.error('getConnectionSize failed:', err.message);
    return sendConnectionError(res, err);
  }
};
const recentSizeFailures = new Map();

// ─── SAARE DATABASES LIST KARO ───────────────────
exports.getDatabases = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    // An Oracle connection has one saved service name, so listing it needs no login
    const { conn, type } = connection.type === 'oracle'
      ? { type: 'oracle' }
      : await getConnection(connection);
    let databases = [];

    if (type === 'mysql') {
      const [rows] = await conn.execute('SHOW DATABASES');
      databases = rows.map(r => Object.values(r)[0]).filter(db =>
        !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(db)
      );
    }

    else if (type === 'postgresql') {
      const result = await conn.query(
        `SELECT datname FROM pg_database
         WHERE datistemplate = false
         ORDER BY datname`
      );
      databases = result.rows.map(r => r.datname);
    }

    else if (type === 'mongodb') {
      const adminDb = conn.db('admin');
      const result = await adminDb.admin().listDatabases();
      databases = result.databases
        .map(d => d.name)
        .filter(d => !['admin', 'local', 'config'].includes(d));
    }
    else if (type === 'oracle') {
      databases = [connection.database || connection.username].filter(Boolean);
    }

    if (req.user.role !== 'admin') {
      const User = require('../models/userModel');
      const currentUser = await User.findById(req.user.id);
      if (currentUser && currentUser.allowedConnections) {
        const allowedConn = currentUser.allowedConnections.find(
          ac => ac.connectionId && ac.connectionId.toString() === req.params.id
        );
        if (allowedConn && Array.isArray(allowedConn.databases) && allowedConn.databases.length > 0 && !allowedConn.databases.includes('*')) {
          databases = databases.filter(db => allowedConn.databases.includes(db));
        }
      }
    }

    res.status(200).json({ success: true, databases });
  } catch (err) {
    console.error('getDatabases failed:', err.message);
    sendConnectionError(res, err);
  }
};

// ─── ADMIN ONLY: GET ALL CONNECTIONS IN SYSTEM ─────
exports.getAllConnectionsAdmin = async (req, res) => {
  try {
    const connections = await Connection.find()
      .populate('user', 'name email role')
      .select('-password')
      .sort({ createdAt: -1 });

    // Includes connections whose owner was deleted, so they can still be shared
    res.status(200).json({ success: true, connections });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── CONNECTION SHARING INFO (GET) ───────────────────
exports.getShareInfo = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (connection.user.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Permission denied!' });
    }

    const User = require('../models/userModel');
    const users = await User.find({ _id: { $ne: req.user.id } })
      .select('name email role');

    res.status(200).json({
      success: true,
      allowedUsers: connection.allowedUsers || [],
      users
    });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── CONNECTION SHARING UPDATE (PUT) ───────────────────
exports.updateShareInfo = async (req, res) => {
  try {
    const { developerIds } = req.body;
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (connection.user.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Permission denied!' });
    }

    connection.allowedUsers = developerIds || [];
    await connection.save();
 
    res.status(200).json({ success: true, message: 'Access updated successfully!' });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── GET CONNECTION AUDIT LOGS (GET) ──────────────────────
exports.getConnectionAuditLogs = async (req, res) => {
  try {
    const { id } = req.params;
    const AuditLog = require('../models/auditLogModel');
    const Connection = require('../models/connectionModel');

    const connection = await Connection.findById(id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const { userId, action, startDate, endDate, queryType } = req.query;
    const filter = { connection: id };

    if (userId) {
      filter.user = userId;
    }
    if (action) {
      filter.action = action;
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) {
        const start = new Date(startDate);
        start.setHours(0, 0, 0, 0);
        filter.createdAt.$gte = start;
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    let logs = await AuditLog.find(filter)
      .populate('user', 'name email role')
      .populate('connection', 'name type')
      .sort({ createdAt: -1 })
      .limit(1000);

    if (queryType) {
      const typeLower = queryType.toLowerCase();
      logs = logs.filter(log => {
        if (log.action !== 'RUN_QUERY') return false;
        const detailsLower = (log.details || '').toLowerCase().trim();
        if (typeLower === 'select') {
          return detailsLower.startsWith('select') || detailsLower.includes('select ');
        }
        if (typeLower === 'insert') {
          return detailsLower.startsWith('insert') || detailsLower.includes('insert ');
        }
        if (typeLower === 'update') {
          return detailsLower.startsWith('update') || detailsLower.includes('update ');
        }
        if (typeLower === 'delete') {
          return detailsLower.startsWith('delete') || detailsLower.includes('delete ') || detailsLower.includes('drop ') || detailsLower.includes('truncate ');
        }
        return detailsLower.includes(typeLower);
      });
    }

    res.status(200).json({ success: true, logs });
  } catch (err) {
    console.error('Connection audit logs fetch error:', err.message);
    res.status(500).json({ message: 'Error fetching connection audit logs', error: err.message });
  }
};

// ─── GET SINGLE CONNECTION (GET) ──────────────────────
exports.getConnectionById = async (req, res) => {
  try {
    const { id } = req.params;
    const connection = await Connection.findById(id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    res.status(200).json({ success: true, connection });
  } catch (err) {
    res.status(500).json({ message: 'Error retrieving connection', error: err.message });
  }
};

// ─── UPDATE CONNECTION SETTINGS (PUT) ──────────────────
exports.updateConnectionSettings = async (req, res) => {
  try {
    const { id } = req.params;
    const { slowQueryThreshold, binlogFilterSettings } = req.body;
    
    const connection = await Connection.findById(id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    if (slowQueryThreshold !== undefined) {
      connection.slowQueryThreshold = parseInt(slowQueryThreshold) || 100;
    }

    if (binlogFilterSettings !== undefined) {
      // Only the operation groups the monitor offers; other saved keys stay as they are
      ['INSERT', 'UPDATE', 'DELETE', 'DDL', 'SP', 'OTHER'].forEach((key) => {
        if (binlogFilterSettings[key] !== undefined) connection.set(`binlogFilterSettings.${key}`, binlogFilterSettings[key] !== false);
      });
    }

    await connection.save();

    res.status(200).json({ 
      success: true, 
      message: 'Connection settings updated successfully!', 
      connection 
    });
  } catch (err) {
    res.status(500).json({ message: 'Error updating settings', error: err.message });
  }
};