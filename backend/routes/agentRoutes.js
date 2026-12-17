const express = require('express');
const rateLimit = require('express-rate-limit');
const agentController = require('../controllers/agentController');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

const router = express.Router();

// Public endpoints are limited: the setup page checks every few seconds, joining is rare
const statusLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false });
const joinLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { message: 'Too many tries. Wait a few minutes.' } });

// Public: used by the setup link and by the agent program
router.get('/invite/:code', statusLimit, agentController.inviteStatus);
router.get('/install/:code/:os', joinLimit, agentController.installScript);
router.post('/join', joinLimit, agentController.join);
router.get('/download/allatone-agent.js', statusLimit, agentController.downloadAgent);

// Signed in: names of agents a connection can use
router.get('/options', protect, agentController.agentOptions);

// Admin
router.get('/', protect, adminOnly, agentController.listAgents);
router.post('/', protect, adminOnly, agentController.createAgent);
router.post('/:id/invite', protect, adminOnly, agentController.newInvite);
router.post('/:id/revoke', protect, adminOnly, agentController.revokeAgent);
router.delete('/:id', protect, adminOnly, agentController.deleteAgent);

module.exports = router;
