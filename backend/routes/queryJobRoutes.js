const express = require('express');
const router = express.Router();
const queryJobController = require('../controllers/queryJobController');
const { protect, checkPermission } = require('../middlewares/authMiddleware');

router.post('/executions/:executionId/cancel', protect, checkPermission('query'), queryJobController.cancelQueryExecution);
router.get('/:jobId', protect, checkPermission('query'), queryJobController.getQueryJob);
router.post('/:jobId/cancel', protect, checkPermission('query'), queryJobController.cancelQueryJob);

module.exports = router;
