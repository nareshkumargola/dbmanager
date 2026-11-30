const express = require('express');
const router = express.Router();
const userController = require('../controllers/userController');
const mfaController = require('../controllers/mfaController');
const { protect, adminOnly, checkPermission } = require('../middlewares/authMiddleware');

// Saare routes protected
router.get('/', protect, checkPermission('userManagement'), userController.getAllUsers);
router.get('/:id', protect, checkPermission('userManagement'), userController.getUserById);
router.post('/', protect, adminOnly, userController.createUser);
router.put('/:id', protect, adminOnly, userController.updateUser);
router.put('/:id/role', protect, adminOnly, userController.updateUserRole);
router.put('/:id/permissions', protect, adminOnly, userController.updateUserPermissions);
router.delete('/:id/mfa', protect, adminOnly, mfaController.adminReset);
router.put('/:id/mfa', protect, adminOnly, mfaController.adminSetMfa);
router.post('/:id/mfa/backup-codes', protect, adminOnly, mfaController.adminRegenerateBackupCodes);
router.delete('/:id', protect, adminOnly, userController.deleteUser);

module.exports = router;