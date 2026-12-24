const { mysqlPool } = require('../config/db');
const mongoose = require('mongoose');
const mysql = require('mysql2/promise');
const Connection = require('../models/connectionModel');
const { saveHistory } = require('./queryHistoryController');
const { saveSlowQuery } = require('./slowQueryController');
const { getConnection } = require('../connections/connectionManager');
const pgCatalog = require('../utils/pgCatalog');
const { runPgEditorQueryDetailed, getQueryTimeoutSeconds } = require('../utils/pgEditorQuery');
const { addDefaultRowLimit: addMysqlDefaultRowLimit, limitEditorResults } = require('../utils/mysqlEditorQuery');
const { registerQueryExecution } = require('../utils/queryExecutionRegistry');
const {
  buildTablePage,
  parseTablePagination,
  quoteMySqlIdentifier,
  quoteSqlIdentifier,
} = require('../utils/tablePagination');
require('dotenv').config();

const checkAccess = (connection, user) => {
  if (user.role === 'admin') return true;
  if (connection.user.toString() === user.id) return true;
  if (connection.allowedUsers && connection.allowedUsers.some(u => u.toString() === user.id)) return true;
  return false;
};

exports.getMysqlTables = async (req, res) => {
  try {
    const [tables] = await mysqlPool.execute('SHOW TABLES');
    res.status(200).json({ success: true, tables });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.getMysqlTableData = async (req, res) => {
  try {
    const { tableName } = req.params;
    const { limit, offset } = parseTablePagination(req.query);
    const [tables] = await mysqlPool.execute('SHOW TABLES');
    const tableNames = tables.map(t => Object.values(t)[0]);
    if (!tableNames.includes(tableName)) {
      return res.status(400).json({ message: 'Table not found!' });
    }
    const [rows] = await mysqlPool.execute(
      `SELECT * FROM ${quoteMySqlIdentifier(tableName)} LIMIT ${limit + 1} OFFSET ${offset}`
    );
    const [columns] = await mysqlPool.execute(
      `SHOW COLUMNS FROM ${quoteMySqlIdentifier(tableName)}`
    );
    const page = buildTablePage(rows, limit, offset);
    res.status(200).json({ success: true, ...page, columns });
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message || 'Error', error: err.message });
  }
};

// Helper to strip client-side DELIMITER commands and clean trailing delimiters
const sanitizeQuery = (sql) => {
  if (!sql) return '';
  
  // Find all custom delimiters first using multiline regex
  const matches = [...sql.matchAll(/^\s*DELIMITER\s+(\S+)/gim)];
  
  // Remove DELIMITER declarations that start on their own line
  let cleaned = sql.replace(/^\s*DELIMITER\s+\S+/gim, '');
  
  // Replace custom delimiters with semicolon
  matches.forEach(m => {
    const delim = m[1];
    if (delim && delim !== ';') {
      const escapedDelim = delim.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      // Replace custom delimiter only when it appears at the end of a line or statement
      const delimRegex = new RegExp(escapedDelim + '\\s*$', 'gm');
      cleaned = cleaned.replace(delimRegex, ';');
    }
  });
  
  cleaned = cleaned.replace(/;+\s*$/, ';');
  return cleaned.trim();
};

// ─── QUERY RUN + HISTORY SAVE ─────────────────────
exports.runMysqlQuery = async (req, res) => {
  let executionHandle;
  try {
    const queryTimeoutMs = getQueryTimeoutSeconds(Boolean(req.backgroundQuery)) * 1000;
    const { query: rawQuery } = req.body;
    const query = sanitizeQuery(rawQuery);
    if (!query) {
      return res.status(400).json({ message: 'Query string cannot be empty after sanitization.' });
    }
    const connectionId = req.query.connectionId;
    const database = req.query.database;
    const preparedQuery = addMysqlDefaultRowLimit(query);

    // Read User role query validation
    const upperQuery = query.toUpperCase();

    // Check if it is a stored procedure DDL command for auditing
    const isStoredProcedureDDL =
      (upperQuery.includes('CREATE') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('ALTER') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('DROP') && upperQuery.includes('PROCEDURE'));

    // Execution time track karo
    const startTime = Date.now();

    let results;
    let truncated = false;
    let connectionDoc = null;

    if (connectionId) {
      // Run against a specific saved connection
      connectionDoc = await Connection.findById(connectionId);
      if (!connectionDoc) {
        return res.status(404).json({ message: 'Connection not found!' });
      }
      if (connectionDoc.type !== 'mysql') {
        return res.status(400).json({ message: 'Only MySQL connections are supported.' });
      }
      if (!checkAccess(connectionDoc, req.user)) {
        return res.status(403).json({ message: 'You do not have access to this connection!' });
      }

      const { validateQueryPermissions } = require('../utils/readOnlyQueryValidator');
      const validation = validateQueryPermissions(
        query,
        req.user,
        'mysql',
        database || connectionDoc.database,
        connectionDoc._id,
        req.backgroundQueryAccessMode || connectionDoc.accessMode || 'readwrite'
      );
      if (!validation.isAllowed) {
        return res.status(403).json({ message: validation.error });
      }

      const useDb = database || connectionDoc.database;
      const { conn } = await getConnection(connectionDoc);
      const preparedQuery = addMysqlDefaultRowLimit(query);
      
      if (useDb) {
        const mysqlConn = await conn.getConnection();
        try {
          await mysqlConn.query(`USE \`${useDb}\``);
          executionHandle = registerQueryExecution(req.body.queryExecutionId, req.user.id, connectionId);
          const queryPromise = mysqlConn.query({
            sql: preparedQuery.query,
            timeout: queryTimeoutMs,
          });
          executionHandle?.setCancel(async () => {
            if (!Number.isInteger(mysqlConn.threadId)) throw new Error('Could not identify the active MySQL session.');
            await conn.query(`KILL QUERY ${mysqlConn.threadId}`);
            return true;
          });
          const [resRows] = await queryPromise;
          const bounded = limitEditorResults(resRows, preparedQuery.limited);
          results = bounded.results;
          truncated = bounded.truncated;
        } finally {
          mysqlConn.release();
        }
      } else {
        const mysqlConn = await conn.getConnection();
        try {
          executionHandle = registerQueryExecution(req.body.queryExecutionId, req.user.id, connectionId);
          const queryPromise = mysqlConn.query({
            sql: preparedQuery.query,
            timeout: queryTimeoutMs,
          });
          executionHandle?.setCancel(async () => {
            if (!Number.isInteger(mysqlConn.threadId)) throw new Error('Could not identify the active MySQL session.');
            await conn.query(`KILL QUERY ${mysqlConn.threadId}`);
            return true;
          });
          const [resRows] = await queryPromise;
          const bounded = limitEditorResults(resRows, preparedQuery.limited);
          results = bounded.results;
          truncated = bounded.truncated;
        } finally {
          mysqlConn.release();
        }
      }
    } else {
      const preparedQuery = addMysqlDefaultRowLimit(query);
      const mysqlConn = await mysqlPool.getConnection();
      try {
        executionHandle = registerQueryExecution(req.body.queryExecutionId, req.user.id, connectionId);
        const queryPromise = mysqlConn.query({
          sql: preparedQuery.query,
          timeout: queryTimeoutMs,
        });
        executionHandle?.setCancel(async () => {
          if (!Number.isInteger(mysqlConn.threadId)) throw new Error('Could not identify the active MySQL session.');
          await mysqlPool.query(`KILL QUERY ${mysqlConn.threadId}`);
          return true;
        });
        const [resRows] = await queryPromise;
        const bounded = limitEditorResults(resRows, preparedQuery.limited);
        results = bounded.results;
        truncated = bounded.truncated;
      } finally {
        mysqlConn.release();
      }
    }

    const executionTime = Date.now() - startTime;

    // Rows count karo
    const rowsAffected = Array.isArray(results)
      ? results.length
      : results.affectedRows || 0;

    // Success history save karo
    await saveHistory(
      req.user.id,
      query,
      'success',
      rowsAffected,
      executionTime,
      null,
      connectionId || null,
      database || (connectionDoc ? connectionDoc.database : null)
    );

    // Writes run here show in the change log monitor with the person who ran them
    if (connectionId && connectionDoc) {
      try {
        const { recordAppChange } = require('../services/changeLog');
        await recordAppChange({ connection: connectionDoc, statement: query, database, userId: req.user.id, io: req.app.get('io') });
      } catch (changeErr) {
        console.error('Failed to record query editor change:', changeErr.message);
      }
    }

    // Stored procedure audit check and log
    if (isStoredProcedureDDL) {
      try {
        let dbName = database;
        if (!dbName && connectionId) {
          const connectionDoc = await Connection.findById(connectionId);
          if (connectionDoc) {
            dbName = connectionDoc.database;
          }
        }
        if (!dbName && !connectionId) {
          dbName = process.env.MYSQL_DATABASE;
        }

        const { logProcedureAudit } = require('./queryHistoryController');
        await logProcedureAudit(
          req.user.id,
          query,
          connectionId,
          req.ip || req.socket.remoteAddress,
          dbName
        );
      } catch (logErr) {
        console.error('Procedure audit logging failed:', logErr.message);
      }
    }

    // Slow query check karo — 100ms se zyada?
    await saveSlowQuery(connectionId, req.user.id, query, executionTime, rowsAffected, req.app.get('io'));

    res.status(200).json({ success: true, results, truncated });
  } catch (err) {
    // Error history save karo
    try {
      await saveHistory(
        req.user.id,
        req.body.query || '',
        'failed',
        0,
        0,
        err.message,
        req.query.connectionId || null,
        req.query.database || null
      );
    } catch (e) {
      console.error('History save error:', e.message);
    }
    res.status(500).json({ message: 'Query Error', error: err.message });
  } finally {
    executionHandle?.finish();
  }
};

exports.getMysqlStats = async (req, res) => {
  try {
    const [size] = await mysqlPool.execute(`
      SELECT 
        table_schema AS 'Database',
        ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS 'Size (MB)'
      FROM information_schema.tables
      WHERE table_schema = ?
      GROUP BY table_schema
    `, [process.env.MYSQL_DATABASE]);
    const [tables] = await mysqlPool.execute('SHOW TABLES');
    const [processes] = await mysqlPool.execute('SHOW PROCESSLIST');
    res.status(200).json({
      success: true,
      stats: {
        size: size[0],
        totalTables: tables.length,
        activeConnections: processes.length,
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.getMongoCollections = async (req, res) => {
  try {
    const collections = await mongoose.connection.db
      .listCollections().toArray();
    res.status(200).json({ success: true, collections });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.getMongoCollectionData = async (req, res) => {
  try {
    const { collectionName } = req.params;
    const { limit, offset } = parseTablePagination(req.query);
    const documents = await mongoose.connection.db
      .collection(collectionName)
      .find({}).sort({ _id: 1 }).skip(offset).limit(limit + 1).toArray();
    const page = buildTablePage(documents, limit, offset);
    res.status(200).json({ success: true, data: page.rows, pagination: page.pagination });
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message || 'Error', error: err.message });
  }
};

exports.getMongoStats = async (req, res) => {
  try {
    const stats = await mongoose.connection.db.stats();
    const collections = await mongoose.connection.db
      .listCollections().toArray();
    res.status(200).json({
      success: true,
      stats: {
        totalCollections: collections.length,
        dataSize: (stats.dataSize / 1024 / 1024).toFixed(2) + ' MB',
        storageSize: (stats.storageSize / 1024 / 1024).toFixed(2) + ' MB',
        totalDocuments: stats.objects,
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

// ─── POSTGRESQL ENDPOINTS ─────────────────────────
exports.getPostgresTables = async (req, res) => {
  try {
    const connectionId = req.query.connectionId;
    if (!connectionId) {
      return res.status(400).json({ message: 'Please specify connectionId!' });
    }
    const connectionDoc = await Connection.findById(connectionId);
    if (!connectionDoc) {
      return res.status(404).json({ message: 'Connection not found!' });
    }
    if (connectionDoc.type !== 'postgresql') {
      return res.status(400).json({ message: 'PostgreSQL connection not found!' });
    }
    if (!checkAccess(connectionDoc, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }
    const { conn } = await getConnection(connectionDoc);
    const result = await conn.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);
    res.status(200).json({ success: true, tables: result.rows });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.getPostgresTableData = async (req, res) => {
  try {
    const { tableName } = req.params;
    const { limit, offset } = parseTablePagination(req.query);
    const connectionId = req.query.connectionId;
    if (!connectionId) {
      return res.status(400).json({ message: 'Please specify connectionId!' });
    }
    const connectionDoc = await Connection.findById(connectionId);
    if (!connectionDoc) {
      return res.status(404).json({ message: 'Connection not found!' });
    }
    if (connectionDoc.type !== 'postgresql') {
      return res.status(400).json({ message: 'Valid PostgreSQL connection not found!' });
    }
    if (!checkAccess(connectionDoc, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }
    const { conn } = await getConnection(connectionDoc);
    
    // Fetch columns
    const columnsResult = await conn.query(`
      SELECT column_name AS "Field", data_type AS "Type"
      FROM information_schema.columns
      WHERE table_name = $1 AND table_schema = 'public'
    `, [tableName]);
    if (columnsResult.rows.length === 0) {
      return res.status(404).json({ message: 'Table not found!' });
    }
    
    const rowsResult = await conn.query(
      `SELECT * FROM ${quoteSqlIdentifier(tableName)} LIMIT $1 OFFSET $2`,
      [limit + 1, offset]
    );
    const page = buildTablePage(rowsResult.rows, limit, offset);
    
    res.status(200).json({
      success: true,
      ...page,
      columns: columnsResult.rows
    });
  } catch (err) {
    res.status(err.statusCode || 500).json({ message: err.message || 'Error', error: err.message });
  }
};

exports.getPostgresStats = async (req, res) => {
  try {
    const connectionId = req.query.connectionId;
    if (!connectionId) {
      return res.status(400).json({ message: 'Please specify connectionId!' });
    }
    const connectionDoc = await Connection.findById(connectionId);
    if (!connectionDoc) {
      return res.status(404).json({ message: 'Connection not found!' });
    }
    if (connectionDoc.type !== 'postgresql') {
      return res.status(400).json({ message: 'Valid PostgreSQL connection not found!' });
    }
    if (!checkAccess(connectionDoc, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }
    const { conn } = await getConnection(connectionDoc);
    const database = req.query.database || connectionDoc.database;
    
    // Cached size: the exact one is measured in the background at most every 15 minutes
    const size = { rows: [{ size: pgCatalog.formatBytes((await pgCatalog.databaseSize(conn, database)).bytes) }] };
    const tables = await conn.query(`
      SELECT COUNT(*) FROM information_schema.tables
      WHERE table_schema = 'public'
    `);
    
    res.status(200).json({
      success: true,
      stats: {
        size: size.rows[0]?.size || '0 bytes',
        totalTables: parseInt(tables.rows[0]?.count) || 0,
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error', error: err.message });
  }
};

exports.runPostgresQuery = async (req, res) => {
  let executionHandle;
  try {
    const { query } = req.body;
    const connectionId = req.query.connectionId;
    
    if (!connectionId) {
      return res.status(400).json({ message: 'Please specify connectionId!' });
    }
    
    const connectionDoc = await Connection.findById(connectionId);
    if (!connectionDoc) {
      return res.status(404).json({ message: 'Connection not found!' });
    }
    if (connectionDoc.type !== 'postgresql') {
      return res.status(400).json({ message: 'Only PostgreSQL connections are supported.' });
    }
    if (!checkAccess(connectionDoc, req.user)) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }
    
    const { conn } = await getConnection(connectionDoc);
    
    const upperQuery = query.toUpperCase();
    
    // Check if it is a stored procedure DDL command for auditing
    const isStoredProcedureDDL =
      (upperQuery.includes('CREATE') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('ALTER') && upperQuery.includes('PROCEDURE')) ||
      (upperQuery.includes('DROP') && upperQuery.includes('PROCEDURE'));
      
    // Execution time track karo
    const startTime = Date.now();
    
    executionHandle = registerQueryExecution(req.body.queryExecutionId, req.user.id, connectionId);
    const result = await runPgEditorQueryDetailed(conn, query, {
      timeoutSeconds: getQueryTimeoutSeconds(Boolean(req.backgroundQuery)),
      onCancel: (cancel) => executionHandle?.setCancel(cancel),
    });
    const executionTime = Date.now() - startTime;
    const { results, truncated } = result;
    const rowsAffected = Array.isArray(results)
      ? results.length
      : results.affectedRows || 0;
    
    // Success history save karo
    await saveHistory(
      req.user.id,
      query,
      'success',
      rowsAffected,
      executionTime,
      null,
      connectionId,
      req.query.database || connectionDoc.database || null
    );
    
    // Stored procedure audit check and log
    if (isStoredProcedureDDL) {
      try {
        const dbName = connectionDoc.database;
        const { logProcedureAudit } = require('./queryHistoryController');
        await logProcedureAudit(
          req.user.id,
          query,
          connectionId,
          req.ip || req.socket.remoteAddress,
          dbName
        );
      } catch (logErr) {
        console.error('Procedure audit logging failed:', logErr.message);
      }
    }
    
    // Slow query check karo — 100ms se zyada?
    await saveSlowQuery(connectionId, req.user.id, query, executionTime, rowsAffected, req.app.get('io'));
    
    res.status(200).json({ success: true, results, truncated });
  } catch (err) {
    // Error history save karo
    try {
      await saveHistory(
        req.user.id,
        req.body.query || '',
        'failed',
        0,
        0,
        err.message,
        req.query.connectionId || null,
        req.query.database || null
      );
    } catch (e) {
      console.error('History save error:', e.message);
    }
    res.status(500).json({ message: 'Query Error', error: err.message });
  } finally {
    executionHandle?.finish();
  }
};