const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const { getConnection, testConnection, closeConnection } = require('../connections/connectionManager');
const { saveHistory } = require('./queryHistoryController');
const { recordAppChange } = require('../services/changeLog');
const { logAuditTrail } = require('../utils/auditLogger');
const { restoreMaskedPassword } = require('../utils/connectionString');
const { mergeViews } = require('../utils/viewUtils');
const { splitOracleStatements } = require('../utils/oracleQueryUtils');
const { collectDatabaseStats } = require('../utils/databaseStatsCollector');
const { getStatsTrends, recordStatsSnapshot } = require('../utils/databaseStatsHistory');

const getObjectCounts = async (conn, type, database) => {
  const counts = { totalTables: 0, views: 0, procedures: 0, functions: 0, triggers: 0, indexes: 0, constraints: 0 };

  if (type === 'mysql') {
    const [rows] = await conn.execute(`
      SELECT SUM(TABLE_TYPE = 'BASE TABLE') AS totalTables, SUM(TABLE_TYPE = 'VIEW') AS views
      FROM information_schema.tables WHERE TABLE_SCHEMA = ?
    `, [database]);
    const [routineRows] = await conn.execute(`
      SELECT ROUTINE_TYPE, COUNT(*) AS count FROM information_schema.routines
      WHERE ROUTINE_SCHEMA = ? GROUP BY ROUTINE_TYPE
    `, [database]);
    const [triggerRows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.triggers WHERE trigger_schema = ?', [database]);
    const [indexRows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.statistics WHERE table_schema = ?', [database]);
    const [constraintRows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.table_constraints WHERE table_schema = ?', [database]);
    counts.totalTables = Number(rows[0]?.totalTables || 0);
    counts.views = Number(rows[0]?.views || 0);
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
    const tableResult = await conn.query(`
      SELECT COUNT(*) FILTER (WHERE table_type = 'BASE TABLE') AS total_tables,
             COUNT(*) FILTER (WHERE table_type = 'VIEW') AS views
      FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
    `);
    const matViewResult = await conn.query(`
      SELECT COUNT(*) AS materialized_views
      FROM pg_matviews
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    `);
    const routineResult = await conn.query(`
      SELECT p.prokind, COUNT(*) AS count FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') GROUP BY p.prokind
    `);
    const triggerResult = await conn.query("SELECT COUNT(*) AS count FROM information_schema.triggers WHERE trigger_schema NOT IN ('pg_catalog', 'information_schema')");
    const indexResult = await conn.query("SELECT COUNT(*) AS count FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema')");
    const constraintResult = await conn.query("SELECT COUNT(*) AS count FROM information_schema.table_constraints WHERE table_schema NOT IN ('pg_catalog', 'information_schema')");
    counts.totalTables = Number(tableResult.rows[0]?.total_tables || 0);
    counts.views = Number(tableResult.rows[0]?.views || 0) + Number(matViewResult.rows[0]?.materialized_views || 0);
    routineResult.rows.forEach(row => {
      if (row.prokind === 'p') counts.procedures = Number(row.count || 0);
      if (row.prokind === 'f') counts.functions = Number(row.count || 0);
    });
    counts.triggers = Number(triggerResult.rows[0]?.count || 0);
    counts.indexes = Number(indexResult.rows[0]?.count || 0);
    counts.constraints = Number(constraintResult.rows[0]?.count || 0);
    return counts;
  }

  if (type === 'mongodb') {
    const collections = await conn.db(database || 'test').listCollections({}, { nameOnly: true }).toArray();
    for (const collection of collections) {
      const isView = collection.type === 'view' || !!collection.options?.viewOn;
      if (isView) {
        counts.views += 1;
        continue;
      }
      counts.totalTables += 1;
      try {
        counts.indexes += (await conn.db(database || 'test').collection(collection.name).indexes()).length;
      } catch (error) {}
      if (collection.options?.validator) counts.constraints += 1;
    }
    return counts;
  }

  if (type === 'oracle') {
    const result = await conn.execute("SELECT object_type, COUNT(*) AS object_count FROM user_objects WHERE object_type IN ('TABLE', 'VIEW', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'INDEX') GROUP BY object_type");
    result.rows.forEach(row => {
      const objectType = row.OBJECT_TYPE || row.object_type;
      const count = Number(row.OBJECT_COUNT || row.object_count || 0);
      if (objectType === 'TABLE') counts.totalTables = count;
      if (objectType === 'VIEW') counts.views = count;
      if (objectType === 'PROCEDURE') counts.procedures = count;
      if (objectType === 'FUNCTION') counts.functions = count;
      if (objectType === 'TRIGGER') counts.triggers = count;
      if (objectType === 'INDEX') counts.indexes = count;
    });
    const constraintResult = await conn.execute('SELECT COUNT(*) AS constraint_count FROM user_constraints');
    counts.constraints = Number(constraintResult.rows[0]?.CONSTRAINT_COUNT || constraintResult.rows[0]?.constraint_count || 0);
  }

  return counts;
};

const checkAccess = (connection, user) => {
  if (user.role === 'admin') return true;
  if (connection.user.toString() === user.id) return true;
  if (connection.allowedUsers && connection.allowedUsers.some(u => u.toString() === user.id)) return true;
  return false;
};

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

    // Pehle test karo
    const testResult = await testConnection({
      type, host, port, username,
      password, database, connectionString, ssl, cloudProvider, caCertificate: cloudCa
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
    });

    // Log to Audit Trail
    await logAuditTrail(
      connection._id,
      req.user.id,
      'CREATE_CONNECTION',
      `[${type.toUpperCase()}] Added new database connection: "${name}" (${host || 'localhost'}:${port || (type === 'mysql' ? 3306 : 5432)})${cloudProvider ? ` on ${cloudProvider}` : ''}`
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
      caCertificate: connCa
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
      if (!password) password = saved.password;
      cloudProvider = saved.cloudProvider;
      if (caCertificate === undefined) caCertificate = saved.caCertificate;
    }

    const result = await testConnection({
      type, host, port, username,
      password, database, connectionString, ssl, cloudProvider, caCertificate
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

    let totalTables = null;
    if (summaryOnly) {
      try {
        if (type === 'mysql') {
          const [countRows] = await conn.execute(
            database
              ? `SELECT COUNT(*) AS totalTables FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'`
              : `SELECT COUNT(*) AS totalTables FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys') AND table_type = 'BASE TABLE'`,
            database ? [database] : []
          );
          totalTables = Number(countRows[0]?.totalTables || 0);
        } else if (type === 'postgresql') {
          const countResult = await conn.query(`
            SELECT COUNT(*) AS total_tables
            FROM information_schema.tables
            WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
              AND table_type = 'BASE TABLE'
          `);
          totalTables = Number(countResult.rows[0]?.total_tables || 0);
        } else if (type === 'mongodb') {
          const collections = await conn.db(database || 'test').listCollections({}, { nameOnly: true }).toArray();
          totalTables = collections.length;
        } else if (type === 'oracle') {
          const countResult = await conn.execute('SELECT COUNT(*) AS TOTAL_TABLES FROM user_tables');
          totalTables = Number(countResult.rows[0]?.TOTAL_TABLES || countResult.rows[0]?.total_tables || 0);
        }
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
          const [tableRows] = await conn.execute(
            `SELECT TABLE_NAME, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS sizeMB, TABLE_ROWS as tableRows 
             FROM information_schema.TABLES 
             WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'
             ORDER BY TABLE_NAME
             LIMIT ${tableLimit} OFFSET ${tableOffset}`,
            [database]
          );
          tables = tableRows.map(r => ({
            [`Tables_in_${database}`]: r.TABLE_NAME,
            name: r.TABLE_NAME,
            sizeMB: parseFloat(r.sizeMB || 0.01),
            rows: r.tableRows || 0
          }));
        } catch (e) {
          const [rows] = await conn.execute(`SHOW TABLES LIMIT ${tableLimit} OFFSET ${tableOffset}`);
          tables = rows.map(r => ({ name: Object.values(r)[0] }));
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
      try {
        const tablesRes = await conn.query(`
          SELECT 
            t.tablename AS table_name,
            t.schemaname AS table_schema,
            c.reltuples AS row_estimate,
            pg_total_relation_size(quote_ident(t.schemaname)||'.'||quote_ident(t.tablename)) AS size_bytes
          FROM pg_tables t
          JOIN pg_namespace n ON n.nspname = t.schemaname
          JOIN pg_class c ON c.relname = t.tablename AND c.relnamespace = n.oid
          WHERE t.schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY t.tablename
          LIMIT $1 OFFSET $2
        `, [tableLimit, tableOffset]);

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
      } catch (e) { tables = []; }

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
      try {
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
      try {
        const procRes = await conn.query(`
          SELECT p.proname AS name, n.nspname AS schema, pg_get_functiondef(p.oid) AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prokind = 'p' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY p.proname
        `);
        procedures = procRes.rows.map(p => ({ name: p.schema === 'public' ? p.name : `${p.schema}.${p.name}`, schema: p.schema, definition: p.definition }));
      } catch (e) { procedures = []; }

      // Functions
      try {
        const funcRes = await conn.query(`
          SELECT p.proname AS name, n.nspname AS schema, pg_get_function_result(p.oid) AS return_type, pg_get_functiondef(p.oid) AS definition
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prokind = 'f' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY p.proname
        `);
        functions = funcRes.rows.map(f => ({ name: f.schema === 'public' ? f.name : `${f.schema}.${f.name}`, schema: f.schema, returnType: f.return_type, definition: f.definition }));
      } catch (e) { functions = []; }

      // Triggers
      try {
        const trigRes = await conn.query(`
          SELECT trigger_name AS name, event_manipulation AS event, event_object_table AS table_name, action_statement AS statement
          FROM information_schema.triggers
          WHERE trigger_schema NOT IN ('pg_catalog', 'information_schema')
          ORDER BY trigger_name
        `);
        triggers = trigRes.rows.map(t => ({ name: t.name, event: t.event, tableName: t.table_name, statement: t.statement }));
      } catch (e) { triggers = []; }

      // Indexes
      try {
        const idxRes = await conn.query(`
          SELECT indexname AS name, tablename AS table_name, schemaname AS schema, indexdef AS definition
          FROM pg_indexes
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY tablename, indexname
        `);
        indexes = idxRes.rows.map(i => ({ name: i.name, tableName: i.schema === 'public' ? i.table_name : `${i.schema}.${i.table_name}`, definition: i.definition }));
      } catch (e) { indexes = []; }

      // Constraints
      try {
        const constRes = await conn.query(`
          SELECT constraint_name AS name, table_name AS table_name, constraint_type AS constraint_type, table_schema AS schema
          FROM information_schema.table_constraints
          WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          ORDER BY table_name, constraint_name
        `);
        constraints = constRes.rows.map(c => ({ name: c.name, tableName: c.schema === 'public' ? c.table_name : `${c.schema}.${c.table_name}`, constraintType: c.constraint_type }));
      } catch (e) { constraints = []; }

      result = { tables, views, procedures, functions, triggers, indexes, constraints };
    }

    else if (type === 'mongodb') {
      const db = conn.db(database || 'test');
      // The listCollections cursor has no skip()/limit() in driver v7, so page the list here
      const allCollections = await db.listCollections().toArray();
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
        const r = await conn.execute(`SELECT table_name FROM user_tables ORDER BY table_name OFFSET ${tableOffset} ROWS FETCH NEXT ${tableLimit} ROWS ONLY`);
        tables = r.rows.map(row => ({ table_name: row.TABLE_NAME || row.table_name || Object.values(row)[0], name: row.TABLE_NAME || row.table_name || Object.values(row)[0], sizeMB: null }));
      } catch (e) {}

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
        const t = await conn.execute(`SELECT trigger_name, table_name, triggering_event FROM user_triggers ORDER BY trigger_name`);
        triggers = t.rows.map(row => ({ name: row.TRIGGER_NAME || row.trigger_name || Object.values(row)[0], tableName: row.TABLE_NAME || row.table_name, event: row.TRIGGERING_EVENT || row.triggering_event }));
      } catch (e) {}

      try {
        const i = await conn.execute(`SELECT index_name, table_name, index_type FROM user_indexes ORDER BY table_name, index_name`);
        indexes = i.rows.map(row => ({ name: row.INDEX_NAME || row.index_name || Object.values(row)[0], tableName: row.TABLE_NAME || row.table_name }));
      } catch (e) {}

      try {
        const c = await conn.execute(`SELECT constraint_name, table_name, constraint_type FROM user_constraints ORDER BY table_name, constraint_name`);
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
    const connection = await Connection.findById(id);

    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    if (!checkAccess(connection, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }

    const database = req.query.database || connection.database;
    const { conn, type } = await getConnection(connection, database);
    let rows = [], columns = [];

    if (type === 'mysql') {
      if (!database) {
        return res.status(400).json({ message: 'Please select a database first!' });
      }

      const [tableRows] = await conn.execute(
        `SELECT * FROM \`${database}\`.\`${tableName}\` LIMIT 100`
      );
      const [cols] = await conn.execute(
        `SHOW COLUMNS FROM \`${database}\`.\`${tableName}\``
      );
      rows = tableRows;
      columns = cols;
    }

    else if (type === 'postgresql') {
      const formattedTable = tableName.includes('.') 
        ? tableName.split('.').map(part => `"${part.replace(/"/g, '')}"`).join('.') 
        : `"${tableName.replace(/"/g, '')}"`;

      const result = await conn.query(
        `SELECT * FROM ${formattedTable} LIMIT 100`
      );
      rows = result.rows;
      columns = result.fields.map(f => ({ Field: f.name, Type: f.dataTypeID }));
    }

    else if (type === 'mongodb') {
      const db = conn.db(database || connection.database || 'test');
      rows = await db.collection(tableName).find({}).limit(100).toArray();
    }

    else if (type === 'oracle') {
      const r = await conn.execute(
        `SELECT * FROM "${tableName}" FETCH FIRST 100 ROWS ONLY`
      );
      rows = r.rows;
      columns = r.metaData ? r.metaData.map(col => ({ Field: col.name, Type: 'OracleType' })) : [];
    }

    res.status(200).json({ success: true, type, rows, columns });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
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
  cleaned = cleaned.replace(/;+/g, ';');
  return cleaned.trim();
};

// ─── QUERY RUN KARO ───────────────────────────────
exports.runQuery = async (req, res) => {
  try {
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
      connection.accessMode || 'readwrite'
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
    const startTime = Date.now();
    let results = [];

    const upperQuery = query ? query.toUpperCase() : '';
    const isStoredProcedureDDL =
      (upperQuery.includes('CREATE') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('ALTER') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('DROP') && upperQuery.includes('PROCEDURE'));

    if (type === 'mysql') {
      if (database) {
        const mysqlConn = await conn.getConnection();
        try {
          await mysqlConn.query(`USE \`${database}\``);
          const [rows] = await mysqlConn.query(query);
          results = rows;
        } finally {
          mysqlConn.release();
        }
      } else {
        const [rows] = await conn.execute(query);
        results = rows;
      }
    }

    else if (type === 'postgresql') {
      const result = await conn.query(query);
      results = result.rows;
    }

    else if (type === 'mongodb') {
      const mongoDb = conn.db(database || connection.database || 'test');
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

      if (upper === 'SHOW TABLES' || upper === 'SHOW COLLECTIONS') {
        const collections = await mongoDb.listCollections().toArray();
        results = collections.map(c => ({ collection_name: c.name, type: c.type || 'collection' }));
      } else if (upper.startsWith('SELECT')) {
        const fromMatch = clean.match(/FROM\s+[`"']?([a-zA-Z0-9_-]+)[`"']?/i);
        if (!fromMatch) {
          throw new Error("MongoDB SQL syntax error: Missing 'FROM <collection_name>'. Example: SELECT * FROM users;");
        }
        const collectionName = fromMatch[1];
        let limit = 100;
        const limitMatch = clean.match(/LIMIT\s+(\d+)/i);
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

        const docs = await mongoDb.collection(collectionName).find(filter).limit(limit).toArray();
        results = docs.map(doc => sanitizeMongoDoc(doc));
      } else {
        const shellMatch = clean.match(/^db\.(?:getCollection\(['"]([^'"]+)['"]\)|([a-zA-Z0-9_-]+))\.(find|findOne|countDocuments|count|aggregate|insertOne|insertMany|updateOne|updateMany|deleteOne|deleteMany)\(([\s\S]*)\)$/);
        if (shellMatch) {
          const collectionName = shellMatch[1] || shellMatch[2];
          const method = shellMatch[3];
          const argsStr = shellMatch[4].trim();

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
            const docs = await mongoDb.collection(collectionName).find(args[0] || {}).limit(100).toArray();
            results = docs.map(doc => sanitizeMongoDoc(doc));
          } else if (method === 'findOne') {
            const doc = await mongoDb.collection(collectionName).findOne(args[0] || {});
            results = doc ? [sanitizeMongoDoc(doc)] : [];
          } else if (method === 'count' || method === 'countDocuments') {
            const count = await mongoDb.collection(collectionName).countDocuments(args[0] || {});
            results = [{ total_count: count }];
          } else if (method === 'aggregate') {
            const docs = await mongoDb.collection(collectionName).aggregate(args[0] || []).toArray();
            results = docs.map(doc => sanitizeMongoDoc(doc));
          } else {
            const writeResult = await mongoDb.collection(collectionName)[method](...args);
            results = { affectedRows: writeResult.modifiedCount || writeResult.deletedCount || (writeResult.insertedId || writeResult.insertedCount ? 1 : 0), result: writeResult };
          }
        } else if (clean.startsWith('{') && clean.endsWith('}')) {
          const filter = JSON.parse(clean);
          const collections = await mongoDb.listCollections().toArray();
          const targetCollection = collections[0]?.name || 'users';
          const docs = await mongoDb.collection(targetCollection).find(filter).limit(100).toArray();
          results = docs.map(doc => sanitizeMongoDoc(doc));
        } else {
          const docs = await mongoDb.collection(clean).find({}).limit(100).toArray();
          results = docs.map(doc => sanitizeMongoDoc(doc));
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

      for (const statement of statements) {
        lastResult = await conn.execute(statement, [], { autoCommit: true });
        totalRowsAffected += lastResult.rowsAffected || 0;
      }

      results = lastResult?.rows || { success: true, rowsAffected: totalRowsAffected };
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

    res.status(200).json({ success: true, results, executionTime });
  } catch (err) {
    // Save failed history
    try {
      await saveHistory(req.user.id, req.body.query || '', 'failed', 0, 0, err.message, req.params.id, req.query.database || null);
    } catch (e) {
      console.error('History save error:', e.message);
    }
    res.status(400).json({ message: err.message || 'Query execution failed', error: err.message || 'Query execution failed' });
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