import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';
import { syncLateFees } from '../middleware/sync-late-fees.js';
import { sync } from '../services/sync.service.js';

// Offline recording is for staff accounts only; admins work online.
const router = Router();
router.use(authenticate, requireRole('staff'), syncLateFees);
router.get('/snapshot', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await sync.snapshot() });
});
router.post('/', async (req, res) => {
  res.json({ success: true, data: await sync.process(req.user.id, req.body) });
});
export default router;
