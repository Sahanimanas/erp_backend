/**
 * Certificates routes — mounted at /api/v1/certificates.
 *
 * Issuing School Leaving and Bonafide certificates is the school office's job:
 * school admins and principals. A super admin has no school of their own, so
 * the controller answers 400.
 */
import { Router } from 'express';
import { requireAuth, requireRole } from '@common/middleware/auth';
import controller from './controller';

const router = Router();
const ADMIN = ['SCHOOL_ADMIN', 'PRINCIPAL'] as const;

// The form: students of a class, then everything the records already know.
router.get('/students', requireAuth, requireRole(...ADMIN), controller.students);
router.get('/prefill', requireAuth, requireRole(...ADMIN), controller.prefill);

// Issued certificates: list (?type=), issue, reprint, remove.
router.get('/', requireAuth, requireRole(...ADMIN), controller.list);
router.post('/', requireAuth, requireRole(...ADMIN), controller.issue);
router.get('/:id', requireAuth, requireRole(...ADMIN), controller.get);
router.delete('/:id', requireAuth, requireRole(...ADMIN), controller.remove);

export default router;
