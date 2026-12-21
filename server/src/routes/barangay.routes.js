import { Router } from 'express';

import {
  listBarangays,
  registerBarangay,
  unregisterBarangay,
} from '../controllers/barangay.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRole } from '../middleware/require-role.js';

const router = Router();

// Staff read the barangay list; registering and unregistering are for admins.
router.use(authenticate, requireRole('admin', 'staff'));

router.get('/', listBarangays);
router.post('/', requireRole('admin'), registerBarangay);
router.delete('/:id', requireRole('admin'), unregisterBarangay);

export default router;
