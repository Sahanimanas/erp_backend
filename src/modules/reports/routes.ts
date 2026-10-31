/**
 * Reports routes — mounted at /api/v1/reports. All read-only.
 *
 * Money reports are for the people who run the school's accounts; the
 * academic ones (attendance, exams, enrolment) are also open to teachers.
 * A super admin has no school of their own, so the controller answers 400.
 */
import { Router } from 'express';
import { requireAuth, requireRole } from '@common/middleware/auth';
import controller from './controller';

const router = Router();

const FINANCE = ['SCHOOL_ADMIN', 'PRINCIPAL', 'ACCOUNTANT'] as const;
const ACADEMIC = ['SCHOOL_ADMIN', 'PRINCIPAL', 'ACCOUNTANT', 'TEACHER'] as const;

router.get('/overview', requireAuth, requireRole(...FINANCE), controller.overview);
router.get('/income', requireAuth, requireRole(...FINANCE), controller.income);
router.get('/expense', requireAuth, requireRole(...FINANCE), controller.expense);
router.get('/financial', requireAuth, requireRole(...FINANCE), controller.financial);
router.get('/fees-due', requireAuth, requireRole(...FINANCE), controller.feesDue);
// Dashboard v2: the day at a glance, staff attendance, and WhatsApp messages sent
// (most of them are fee reminders).
router.get('/snapshot', requireAuth, requireRole(...FINANCE), controller.snapshot);
router.get('/staff-attendance', requireAuth, requireRole(...FINANCE), controller.staffAttendance);
router.get('/whatsapp', requireAuth, requireRole(...FINANCE), controller.whatsapp);

router.get('/attendance', requireAuth, requireRole(...ACADEMIC), controller.attendance);
router.get('/exams', requireAuth, requireRole(...ACADEMIC), controller.examList);
router.get('/exam', requireAuth, requireRole(...ACADEMIC), controller.exam);
router.get('/exam-summary', requireAuth, requireRole(...ACADEMIC), controller.examSummary);
router.get('/students', requireAuth, requireRole(...ACADEMIC), controller.students);
router.get('/birthdays', requireAuth, requireRole(...ACADEMIC), controller.birthdays);

export default router;
