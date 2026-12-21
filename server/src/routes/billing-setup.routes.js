import { Router } from 'express';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';
import { listBillingSetups, saveBillingSetup } from '../controllers/billing-setup.controller.js';

const router = Router();
// Staff read this month's setups to record meter readings; admins set them up.
router.use(authenticate, requireRole('admin', 'staff'));
router.get('/', listBillingSetups);
router.put('/', requireRole('admin'), saveBillingSetup);
export default router;
