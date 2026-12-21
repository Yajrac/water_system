import { Router } from 'express';
import { syncLateFees } from '../middleware/sync-late-fees.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';
import { previewBills, generateBills, listBills } from '../controllers/bill.controller.js';
const router = Router();
// Staff view bills; generating bills is for admins.
router.use(authenticate, requireRole('admin', 'staff'), syncLateFees);
router.get('/', listBills);
router.post('/preview', requireRole('admin'), previewBills);
router.post('/generate', requireRole('admin'), generateBills);
export default router;
