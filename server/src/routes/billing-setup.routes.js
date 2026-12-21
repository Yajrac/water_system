import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';
import { listBillingSetups, saveBillingSetup } from '../controllers/billing-setup.controller.js';

const router = Router();
// Admins and staff set up this month's billing (online); generating bills stays with admins.
router.use(authenticate, requireRole('admin', 'staff'));
router.get('/', listBillingSetups);
router.put('/', saveBillingSetup);
export default router;
