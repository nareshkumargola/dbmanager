const express = require('express');
const router = express.Router();
const sftpController = require('../controllers/sftpController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');

router.get('/destinations', protect, checkPermission('backup'), sftpController.listDestinations);
router.post('/destinations/test', protect, adminOnly, sftpController.testNewDestination);
router.post('/destinations', protect, adminOnly, sftpController.createDestination);
router.put('/destinations/:id', protect, adminOnly, sftpController.updateDestination);
router.patch('/destinations/:id/status', protect, adminOnly, sftpController.setDestinationStatus);
router.post('/destinations/:id/test', protect, adminOnly, sftpController.testSavedDestination);
router.get('/backups', protect, adminOnly, sftpController.listRemoteBackups);
router.get('/transfers', protect, checkPermission('backup'), sftpController.listTransfers);

module.exports = router;
