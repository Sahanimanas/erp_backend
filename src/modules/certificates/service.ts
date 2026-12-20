import { db } from '@common/database/client';
import paymentsService from '../payments/service';

/**
 * Certificates — the School Leaving and Bonafide certificates a school issues.
 *
 * The office picks a student; `prefill` fills the form from the records the
 * rest of the ERP keeps (admission, PEN/APAAR, attendance for the session, fee
 * dues), the clerk checks and completes it, and `issue` saves it. Each issued
 * certificate stores everything it prints — school header, student details and
 * the form — so a reprint matches the original even after records change.
 *
 * Every query carries the caller's schoolId; nothing reads another school.
 */

export const TYPES = ['SCHOOL_LEAVING', 'BONAFIDE'] as const;
export type CertificateType = (typeof TYPES)[number];
const PREFIX: Record<CertificateType, string> = { SCHOOL_LEAVING: 'SLC', BONAFIDE: 'BC' };

/** The form fields of each certificate, and which of them must be filled. */
const FIELDS: Record<CertificateType, { key: string; required?: boolean }[]> = {
  SCHOOL_LEAVING: [
    { key: 'enrollmentNo', required: true }, { key: 'penNo', required: true }, { key: 'apaarNo', required: true },
    { key: 'guardianRelation' }, { key: 'qualifiedFor', required: true }, { key: 'admissionDate', required: true },
    { key: 'leavingDate', required: true }, { key: 'totalWorkingDays' }, { key: 'totalPresent' }, { key: 'extraActivity' },
    { key: 'character', required: true }, { key: 'leavingReason' }, { key: 'dueAmount' },
  ],
  BONAFIDE: [
    { key: 'enrollmentNo' }, { key: 'purpose', required: true }, { key: 'character' },
  ],
};
const LABEL: Record<string, string> = {
  enrollmentNo: 'Enrollment Number', penNo: 'PEN Number', apaarNo: 'AAPAR Number',
  qualifiedFor: 'Candidate Qualified For Higher Classes', admissionDate: 'Admission Date', leavingDate: 'Leaving Date',
  totalWorkingDays: 'Total Working Days', totalPresent: 'Total Present', dueAmount: 'Due Amount',
  character: 'Candidate Character', purpose: 'Purpose',
};

// ── Dates (Indian calendar) ───────────────────────────────────────────────────
const IST_OFFSET_MS = 330 * 60 * 1000;
const istDay = (d: Date | string) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const isDay = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-10-05" → "Oct-2026", the fee engine's month label. */
const feeMonth = (ymd: string) => `${MONTHS[Number(ymd.slice(5, 7)) - 1]}-${ymd.slice(0, 4)}`;

const fullName = (u?: { firstName?: string | null; lastName?: string | null } | null) =>
  `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim();
const isType = (t: unknown): t is CertificateType => TYPES.includes(t as any);
const text = (v: unknown, max = 300) => String(v ?? '').trim().slice(0, max);

const STUDENT_SELECT = {
  id: true, rollNumber: true, gender: true, dateOfBirth: true, photo: true, isActive: true, leftDate: true,
  admissionDate: true, admissionNumber: true, registrationNo: true, penNumber: true, apaarNo: true, session: true,
  fatherName: true, motherName: true, guardianName: true, address: true, permanentAddress: true, city: true, pincode: true,
  user: { select: { firstName: true, lastName: true } },
  section: { select: { name: true, classId: true, class: { select: { name: true, academicYear: { select: { name: true } } } } } },
} as const;

type StudentRow = NonNullable<Awaited<ReturnType<typeof findStudent>>>;
const findStudent = (schoolId: string, studentId: string) =>
  db.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null }, select: STUDENT_SELECT });

export class CertificatesService {
  /** Students of a class (current and those who left) for the Student picker. */
  async students(schoolId: string, classId?: string) {
    if (!classId) return [];
    const rows = await db.student.findMany({
      where: { schoolId, deletedAt: null, section: { classId } },
      select: {
        id: true, rollNumber: true, isActive: true, fatherName: true, admissionNumber: true,
        user: { select: { firstName: true, lastName: true } },
        section: { select: { name: true } },
      },
      orderBy: [{ isActive: 'desc' }, { rollNumber: 'asc' }],
    });
    return rows.map((s) => ({
      id: s.id, name: fullName(s.user), rollNumber: s.rollNumber, section: s.section?.name ?? '',
      fatherName: s.fatherName ?? '', admissionNo: s.admissionNumber ?? '', isActive: s.isActive !== false,
    }));
  }

  /** The school's letterhead, as printed at the top of every certificate. */
  private async letterhead(schoolId: string) {
    const s = await db.school.findUnique({
      where: { id: schoolId },
      select: {
        name: true, phone: true, address: true, city: true, state: true, pincode: true, logo: true, watermark: true,
        registrationNumber: true, schoolCode: true, principalName: true,
      },
    });
    const place = [s?.city, s?.state].filter(Boolean).join(', ');
    return {
      name: s?.name ?? '',
      address: [s?.address, place && s?.pincode ? `${place} - ${s.pincode}` : place || s?.pincode].filter(Boolean).join(', '),
      phone: s?.phone ?? '',
      logo: s?.logo ?? '',
      // A school may upload its own watermark; otherwise the logo is used, faded.
      watermark: s?.watermark || s?.logo || '',
      registrationNo: s?.registrationNumber ?? '',
      udise: s?.schoolCode ?? '',
      principalName: s?.principalName ?? '',
    };
  }

  private async student(schoolId: string, studentId: string): Promise<StudentRow> {
    const s = await findStudent(schoolId, studentId);
    if (!s) throw new Error('Student not found');
    return s;
  }

  /** The student details a certificate prints, read from the record. */
  private studentPart(s: StudentRow) {
    const address = [s.address, s.city, s.pincode].filter(Boolean).join(', ');
    return {
      name: fullName(s.user),
      fatherName: s.fatherName ?? '',
      motherName: s.motherName ?? '',
      guardianName: s.guardianName ?? '',
      gender: s.gender ?? '',
      dob: s.dateOfBirth ? istDay(s.dateOfBirth) : '',
      className: s.section?.class?.name ?? '',
      section: s.section?.name ?? '',
      session: s.session || s.section?.class?.academicYear?.name || '',
      rollNumber: s.rollNumber ?? '',
      admissionNo: s.admissionNumber ?? '',
      permanentAddress: s.permanentAddress || address,
      temporaryAddress: address,
      photo: s.photo ?? '',
    };
  }

  /** The next reference number for the school and type, e.g. "SLC-2026-0007". */
  private async nextReference(schoolId: string, type: CertificateType) {
    const prefix = `${PREFIX[type]}-${istDay(new Date()).slice(0, 4)}-`;
    const rows = await db.certificate.findMany({
      where: { schoolId, type, referenceNo: { startsWith: prefix } },
      select: { referenceNo: true },
    });
    const max = rows.reduce((m, r) => Math.max(m, Number(r.referenceNo.slice(prefix.length)) || 0), 0);
    return `${prefix}${String(max + 1).padStart(4, '0')}`;
  }

  /** Attendance for the student's session up to the leaving date: days marked, days present. */
  private async attendance(schoolId: string, s: StudentRow, leavingDate: string) {
    const sessionName = s.session || s.section?.class?.academicYear?.name;
    const year = await db.academicYear.findFirst({
      where: { schoolId, ...(sessionName ? { name: sessionName } : { isActive: true }) },
      select: { startDate: true, endDate: true },
    });
    const gte = year?.startDate ?? new Date(`${leavingDate.slice(0, 4)}-04-01T00:00:00.000+05:30`);
    const end = new Date(`${leavingDate}T23:59:59.999+05:30`);
    const lte = year?.endDate && year.endDate < end ? year.endDate : end;
    const rows = await db.studentAttendance.groupBy({
      by: ['status'], where: { schoolId, studentId: s.id, date: { gte, lte } }, _count: true,
    });
    const total = rows.reduce((n, r) => n + r._count, 0);
    // PRESENT and LATE count as attended — the rule the rest of the ERP uses.
    const present = rows.filter((r) => r.status === 'PRESENT' || r.status === 'LATE').reduce((n, r) => n + r._count, 0);
    return total ? { totalWorkingDays: String(total), totalPresent: String(present) } : { totalWorkingDays: '', totalPresent: '' };
  }

  /** Fee still owed: till the leaving month for a current student, the whole ledger for one who left. */
  private async due(schoolId: string, s: StudentRow, leavingDate: string) {
    try {
      if (s.isActive !== false && s.section?.classId) {
        const rows = await paymentsService.classMonthlyDues(schoolId, s.section.classId, feeMonth(leavingDate));
        const row = rows.find((r: any) => r.studentId === s.id);
        return row && row.totalDue > 0 ? String(Math.round(row.totalDue)) : '';
      }
      const ledger = await paymentsService.getStudentLedger(schoolId, s.id);
      const due = Number(ledger?.totals?.due) || 0;
      return due > 0 ? String(Math.round(due)) : '';
    } catch {
      return '';
    }
  }

  /**
   * Suggested values for the form: the next reference number, what the
   * records already know, and any certificate of this type already issued to
   * the student (so a second copy is a choice, not an accident).
   */
  async prefill(schoolId: string, type: unknown, studentId: string) {
    if (!isType(type)) throw new Error('Unknown certificate type');
    const s = await this.student(schoolId, studentId);
    const leavingDate = s.leftDate ? istDay(s.leftDate) : istDay(new Date());
    const [school, referenceNo, existing] = await Promise.all([
      this.letterhead(schoolId),
      this.nextReference(schoolId, type),
      db.certificate.findMany({
        where: { schoolId, type, studentId, deletedAt: null },
        select: { id: true, referenceNo: true, issueDate: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    const common = { referenceNo, enrollmentNo: s.registrationNo || s.admissionNumber || '' };
    const fields = type === 'SCHOOL_LEAVING'
      ? {
          ...common,
          penNo: s.penNumber ?? '',
          apaarNo: s.apaarNo ?? '',
          guardianRelation: s.fatherName ? 'FATHER' : s.motherName ? 'MOTHER' : '',
          qualifiedFor: '',
          admissionDate: s.admissionDate ? istDay(s.admissionDate) : '',
          leavingDate,
          ...(await this.attendance(schoolId, s, leavingDate)),
          extraActivity: '',
          character: 'GOOD',
          leavingReason: '',
          dueAmount: await this.due(schoolId, s, leavingDate),
        }
      : { ...common, purpose: '', character: 'GOOD' };
    return { school, student: this.studentPart(s), fields, existing };
  }

  /** Issue a certificate: check the form, then store everything it prints. */
  async issue(schoolId: string, userId: string | undefined, input: any) {
    const type = input?.type;
    if (!isType(type)) throw new Error('Unknown certificate type');
    const s = await this.student(schoolId, String(input?.studentId ?? ''));
    const raw = input?.fields ?? {};

    const referenceNo = text(raw.referenceNo, 60);
    if (!referenceNo) throw new Error('Reference No is required');
    const fields: Record<string, string> = {};
    for (const f of FIELDS[type]) {
      fields[f.key] = text(raw[f.key]);
      if (f.required && !fields[f.key]) throw new Error(`${LABEL[f.key] ?? f.key} is required`);
    }
    for (const k of ['admissionDate', 'leavingDate']) {
      if (fields[k] && !isDay(fields[k])) throw new Error(`${LABEL[k]} is not a valid date`);
    }
    if (fields.admissionDate && fields.leavingDate && fields.admissionDate > fields.leavingDate) {
      throw new Error('Leaving Date must be on or after the Admission Date');
    }
    for (const k of ['totalWorkingDays', 'totalPresent', 'dueAmount']) {
      if (fields[k] && !/^\d+(\.\d+)?$/.test(fields[k])) throw new Error(`${LABEL[k]} must be a number`);
    }
    if (fields.totalWorkingDays && fields.totalPresent && Number(fields.totalPresent) > Number(fields.totalWorkingDays)) {
      throw new Error('Total Present cannot be more than Total Working Days');
    }
    const issueDate = isDay(input?.issueDate) ? input.issueDate : istDay(new Date());

    const taken = await db.certificate.findFirst({ where: { schoolId, type, referenceNo }, select: { id: true } });
    if (taken) throw new Error(`Reference No ${referenceNo} is already used — use another number`);

    const [school, issuer] = await Promise.all([
      this.letterhead(schoolId),
      userId ? db.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } }) : null,
    ]);
    const student = this.studentPart(s);
    try {
      return await db.certificate.create({
        data: {
          schoolId, type, referenceNo, studentId: s.id, studentName: student.name,
          className: student.section ? `${student.className}-${student.section}` : student.className,
          session: student.session || null,
          data: { school, student, fields },
          issueDate,
          issuedBy: fullName(issuer) || null,
        },
      });
    } catch (e: any) {
      // Two clerks saving the same number at once: the unique index decides.
      if (e?.code === 'P2002') throw new Error(`Reference No ${referenceNo} is already used — use another number`);
      throw e;
    }
  }

  /** Issued certificates of a type, newest first. */
  async list(schoolId: string, type: unknown) {
    if (!isType(type)) throw new Error('Unknown certificate type');
    return db.certificate.findMany({
      where: { schoolId, type, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 2000,
    });
  }

  async get(schoolId: string, id: string) {
    const c = await db.certificate.findFirst({ where: { id, schoolId, deletedAt: null } });
    if (!c) throw new Error('Certificate not found');
    return c;
  }

  /** Hide a certificate issued by mistake; its reference number stays used. */
  async remove(schoolId: string, id: string) {
    await this.get(schoolId, id);
    await db.certificate.update({ where: { id }, data: { deletedAt: new Date() } });
    return { id };
  }
}

export default new CertificatesService();
