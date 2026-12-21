import { Router } from 'express';
import { syncLateFees } from '../middleware/sync-late-fees.js';
import * as controller from '../controllers/customer.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';

const router = Router();
// Staff add, edit and view customers; imports, connections and status changes are for admins.
const adminOnly = requireRole('admin');
router.use(authenticate, requireRole('admin', 'staff'), syncLateFees);
router.get('/', controller.list);
router.post('/', controller.create);
router.post('/check-duplicate', controller.duplicate);
router.post('/import', adminOnly, controller.importRecords);
router.post('/import/preview', adminOnly, controller.previewImport);
router.get('/connections', adminOnly, controller.connections);
router.get('/:id', controller.profile);
router.put('/:id', controller.update);
router.patch('/:id/status', adminOnly, controller.status);
export default router;
