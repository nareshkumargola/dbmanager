const express = require('express');
const router = express.Router();
const connectionController = require('../controllers/connectionController');
const changeLogController = require('../controllers/changeLogController');
const mysqlUserController = require('../controllers/mysqlUserController');
const mongoUserController = require('../controllers/mongoUserController');
const pgUserController = require('../controllers/pgUserController');
const oracleUserController = require('../controllers/oracleUserController');
const queryJobController = require('../controllers/queryJobController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');

// Saare routes protected
router.get('/', protect, connectionController.getConnections);
router.get('/all', protect, checkPermission('userManagement'), connectionController.getAllConnectionsAdmin);
router.post('/', protect, checkPermission('connections'), connectionController.createConnection);
router.post('/test', protect, checkPermission('connections'), connectionController.testConnectionRoute);
router.put('/:id', protect, checkPermission('connections'), connectionController.updateConnection);
router.delete('/:id', protect, checkPermission('connections'), connectionController.deleteConnection);

// Database operations
router.get('/:id/objects', protect, checkPermission('query'), connectionController.getDatabaseObjects);
router.get('/:id/table/:tableName/ddl', protect, checkPermission('query'), connectionController.getTableDDL);
router.get('/:id/table/:tableName', protect, checkPermission('query'), connectionController.getTableData);
router.post('/:id/query/jobs', protect, checkPermission('query'), queryJobController.submitConnectionQuery);
router.post('/:id/query', protect, checkPermission('query'), connectionController.runQuery);
router.get('/:id/stats', protect, checkPermission('query'), connectionController.getDatabaseStats);
router.get('/:id/databases', protect, checkPermission('query'), connectionController.getDatabases);
router.get('/:id/size', protect, connectionController.getConnectionSize);

// Sharing operations
router.get('/:id/share', protect, checkPermission('connections'), connectionController.getShareInfo);
router.put('/:id/share', protect, checkPermission('connections'), connectionController.updateShareInfo);

// Change log monitoring (binlog, WAL, oplog, redo)
router.get('/:id/binlog/status', protect, checkPermission('binlog'), changeLogController.getStatus);
router.post('/:id/binlog/start', protect, checkPermission('binlog'), changeLogController.startCapture);
router.post('/:id/binlog/stop', protect, checkPermission('binlog'), changeLogController.stopCapture);
router.get('/:id/binlog/history', protect, checkPermission('binlog'), changeLogController.getHistory);
router.get('/:id/binlog/summary', protect, checkPermission('binlog'), changeLogController.getSummary);
router.delete('/:id/binlog/history', protect, checkPermission('binlog'), changeLogController.clearHistory);
router.get('/:id/binlog/files', protect, checkPermission('binlog'), changeLogController.getBinlogFiles);
router.get('/:id/binlog/raw', protect, checkPermission('binlog'), changeLogController.getBinlogRaw);

// MySQL user management
router.get('/:id/mysql-users', protect, mysqlUserController.listMySQLUsers);
router.get('/:id/mysql-users/:username/:host', protect, mysqlUserController.getMySQLUserPrivileges);
router.post('/:id/mysql-users', protect, mysqlUserController.createMySQLUser);
router.delete('/:id/mysql-users/:username/:host', protect, mysqlUserController.deleteMySQLUser);
router.put('/:id/mysql-users/:username/:host/password', protect, mysqlUserController.updateMySQLUserPassword);
router.put('/:id/mysql-users/:username/:host/privileges', protect, mysqlUserController.updateMySQLUserPrivileges);

// MongoDB user management
router.get('/:id/mongo-users', protect, mongoUserController.listMongoUsers);
router.post('/:id/mongo-users', protect, mongoUserController.createMongoUser);
router.delete('/:id/mongo-users/:username/:dbName', protect, mongoUserController.deleteMongoUser);
router.put('/:id/mongo-users/:username/:dbName/password', protect, mongoUserController.updateMongoUserPassword);
router.put('/:id/mongo-users/:username/:dbName/roles', protect, mongoUserController.updateMongoUserRoles);

// PostgreSQL user management
router.get('/:id/pg-users', protect, pgUserController.listPGUsers);
router.post('/:id/pg-users', protect, pgUserController.createPGUser);
router.delete('/:id/pg-users/:username', protect, pgUserController.deletePGUser);
router.put('/:id/pg-users/:username/password', protect, pgUserController.updatePGUserPassword);
router.put('/:id/pg-users/:username/roles', protect, pgUserController.updatePGUserRoles);

// Oracle user management
router.get('/:id/oracle-users', protect, checkPermission('userManagement'), oracleUserController.listUsers);
router.get('/:id/oracle-users/:username/roles', protect, checkPermission('userManagement'), oracleUserController.getRoles);
router.post('/:id/oracle-users', protect, checkPermission('userManagement'), oracleUserController.createUser);
router.put('/:id/oracle-users/:username/roles', protect, checkPermission('userManagement'), oracleUserController.updateRoles);
router.put('/:id/oracle-users/:username/password', protect, checkPermission('userManagement'), oracleUserController.updatePassword);
router.delete('/:id/oracle-users/:username', protect, checkPermission('userManagement'), oracleUserController.deleteUser);

// Shared audit logs
router.get('/:id/audit-logs', protect, checkPermission('auditLogs'), connectionController.getConnectionAuditLogs);

// Connection detail and settings update
router.get('/:id', protect, connectionController.getConnectionById);
router.put('/:id', protect, checkPermission('connections'), connectionController.updateConnection);
router.put('/:id/settings', protect, checkPermission('connections'), connectionController.updateConnectionSettings);

module.exports = router;