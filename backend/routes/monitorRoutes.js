const express = require('express');
const router = express.Router();
const monitorController = require('../controllers/monitorController');
const systemStatusController = require('../controllers/systemStatusController');
const { protect, checkPermission } = require('../middlewares/authMiddleware');
const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');

// Every /:id route is about one connection: only its owner, people it is shared with, and admins
// may read its metrics, see or resolve its alerts, or change where its alerts are sent.
const requireConnectionAccess = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Connection not found!' });
    const connection = await Connection.findById(req.params.id).select('user allowedUsers').lean();
    if (!connection) return res.status(404).json({ message: 'Connection not found!' });
    const isOwner = String(connection.user) === String(req.user.id);
    const isShared = (connection.allowedUsers || []).some((userId) => String(userId) === String(req.user.id));
    if (req.user.role !== 'admin' && !isOwner && !isShared) {
      return res.status(403).json({ message: 'You do not have access to this connection!' });
    }
    return next();
  } catch (err) {
    return res.status(500).json({ message: 'Could not check access', error: err.message });
  }
};

router.get('/overview', protect, monitorController.getDashboardPerformanceOverview);
// Before '/:id' so "system-status" is not read as a connection id
router.get('/system-status', protect, systemStatusController.getSystemStatus);
router.get('/:id', protect, requireConnectionAccess, monitorController.getMonitoringData);
router.get('/:id/history', protect, requireConnectionAccess, monitorController.getMonitoringHistory);
router.get('/:id/tables', protect, requireConnectionAccess, monitorController.getTableDetails);

router.get('/:id/alerts', protect, requireConnectionAccess, monitorController.getConnectionAlerts);
router.post('/:id/alerts/:alertId/resolve', protect, checkPermission('monitor'), requireConnectionAccess, monitorController.resolveAlert);
router.put('/:id/alert-settings', protect, checkPermission('monitor'), requireConnectionAccess, monitorController.updateAlertSettings);

module.exports = router;