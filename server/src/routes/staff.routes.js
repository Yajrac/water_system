import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';
import { staffService } from '../services/staff.service.js';

// Admins manage staff accounts.
const router = Router();
router.use(authenticate, requireRole('admin'));
router.get('/', async (req, res) => {
  res.json({ success: true, data: await staffService.list() });
});
router.post('/', async (req, res) => {
  res.status(201).json({ success: true, data: await staffService.create(req.body, req.user.id) });
});
router.patch('/:id', async (req, res) => {
  res.json({ success: true, data: await staffService.update(req.params.id, req.body, req.user.id) });
});
export default router;
