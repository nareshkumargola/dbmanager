const express = require('express');
const router = express.Router();
const sftpController = require('../controllers/sftpController');
const sftpManagementController = require('../controllers/sftpManagementController');
const sftpBackupScheduleController = require('../controllers/sftpBackupScheduleController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');

router.get('/destinations', protect, checkPermission('backup'), sftpController.listDestinations);
router.post('/destinations/test', protect, adminOnly, sftpController.testNewDestination);
router.post('/destinations', protect, adminOnly, sftpController.createDestination);
router.put('/destinations/:id', protect, adminOnly, sftpController.updateDestination);
router.patch('/destinations/:id/status', protect, adminOnly, sftpController.setDestinationStatus);
router.post('/destinations/:id/test', protect, adminOnly, sftpController.testSavedDestination);
router.get('/backups', protect, adminOnly, sftpController.listRemoteBackups);
router.get('/transfers', protect, checkPermission('backup'), sftpController.listTransfers);

router.get('/connections', protect, adminOnly, sftpManagementController.listConnections);
router.post('/connections/test', protect, adminOnly, sftpManagementController.testNewConnection);
router.post('/connections', protect, adminOnly, sftpManagementController.createConnection);
router.put('/connections/:id', protect, adminOnly, sftpManagementController.updateConnection);
router.patch('/connections/:id/status', protect, adminOnly, sftpManagementController.setConnectionStatus);
router.delete('/connections/:id', protect, adminOnly, sftpManagementController.deleteConnection);
router.post('/connections/:id/test', protect, adminOnly, sftpManagementController.testSavedConnection);
router.get('/connections/:id/files', protect, adminOnly, sftpManagementController.listFiles);
router.post('/connections/:id/files/folders', protect, adminOnly, sftpManagementController.createFolder);
router.post('/connections/:id/files/rename', protect, adminOnly, sftpManagementController.renameFile);
router.delete('/connections/:id/files', protect, adminOnly, sftpManagementController.deleteFile);
router.post(
  '/connections/:id/files/upload',
  protect,
  adminOnly,
  (req, res, next) => sftpManagementController.fileUploadMiddleware.single('file')(req, res, (err) => {
    if (err) {
      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message: err.code === 'LIMIT_FILE_SIZE' ? 'The uploaded file exceeds the 50 MB limit.' : 'Could not read the uploaded file.',
      });
    }
    return next();
  }),
  sftpManagementController.uploadFile,
);
router.get('/connections/:id/files/download', protect, adminOnly, sftpManagementController.downloadFile);
router.get('/connections/:id/transfers', protect, adminOnly, sftpManagementController.listTransfers);
router.get('/schedules', protect, adminOnly, sftpBackupScheduleController.listSchedules);
router.post('/schedules', protect, adminOnly, sftpBackupScheduleController.createSchedule);
router.put('/schedules/:id', protect, adminOnly, sftpBackupScheduleController.updateSchedule);
router.patch('/schedules/:id/status', protect, adminOnly, sftpBackupScheduleController.setScheduleStatus);
router.delete('/schedules/:id', protect, adminOnly, sftpBackupScheduleController.deleteSchedule);
router.post('/schedules/:id/run', protect, adminOnly, sftpBackupScheduleController.runNow);
router.get('/schedules/:id/runs', protect, adminOnly, sftpBackupScheduleController.listRuns);

module.exports = router;
