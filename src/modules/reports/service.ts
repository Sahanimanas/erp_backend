import { db } from '@common/database/client';
import paymentsService from '../payments/service';
import accountingService from '../accounting/service';

/**
 * Reports — one read-only module that answers "how is the school doing" across
 * money, attendance, exams and enrolment.
 *
 * Nothing here writes. Every figure is read from the same tables, with the same
 * rules, as the screen that records it, so a report never disagrees with the
 * page a clerk is looking at:
 *
 *   fee income      FeePayment rows of kind PAID (`amount`). DISCOUNT rows are
 *                   concessions, not money received; EXTRA rows are charges.
 *                   Split into school fee / transport / admission / books by
 *                   fee-type name (see feeCategory).
 *   other income    Transaction rows of type INCOME (Office Accounting).
 *   expense         SalaryPayment rows with status PAID (Payroll) plus
 *                   Transaction rows of type EXPENSE (Office Accounting).
 *                   Neither module writes into the other, so adding them
 *                   together does not double count.
 *   fee dues        PaymentsService's own ledger engine — the numbers match the
 *                   Fee Payment and demand-bill screens exactly.
 *   attendance      PRESENT and LATE count as attended, the rule Student
 *                   Profile and the mobile app already use.
 *   exam results    pass marks and max marks resolved in the same order as
 *                   Result Management (schedule → exam subject → subject).
 *
 * Every query is scoped by the caller's schoolId; there is no path that reads
 * another tenant's rows.
 */

const N = (v: any) => Number(v ?? 0);

// ── Dates ─────────────────────────────────────────────────────────────────────
// Attendance dates are stored as IST midnight (18:30Z the previous day) and
// fee payments carry an instant. Ranges and day/month buckets are therefore
// computed in IST, or a record near midnight lands on the wrong day.
const IST_OFFSET_MS = 330 * 60 * 1000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Calendar day (YYYY-MM-DD) an instant falls on in India. */
export const istDay = (d: Date | string) => new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
/** Calendar month (YYYY-MM) an instant falls on in India. */
const istMonth = (d: Date | string) => istDay(d).slice(0, 7);

export interface Range { from: string; to: string; gte: Date; lte: Date }

/**
 * Parse a `from`/`to` pair (YYYY-MM-DD, inclusive, Indian calendar days).
 * Defaults to the current month so far.
 */
/** A real calendar day in YYYY-MM-DD — "2026-99-99" and "2026-02-30" are not. */
const isDay = (s: unknown): s is string => {
  if (typeof s !== 'string' || !YMD.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

export function parseRange(from?: any, to?: any): Range {
  const today = istDay(new Date());
  const f = isDay(from) ? from : `${today.slice(0, 7)}-01`;
  const t = isDay(to) ? to : today;
  if (f > t) throw new Error('"From" date must be on or before the "To" date');
  return {
    from: f,
    to: t,
    gte: new Date(`${f}T00:00:00.000+05:30`),
    lte: new Date(`${t}T23:59:59.999+05:30`),
  };
}

/** Every YYYY-MM from the range's first month to its last, so empty months still show. */
function monthsIn(range: Range): string[] {
  const out: string[] = [];
  let [y, m] = range.from.slice(0, 7).split('-').map(Number);
  const [ey, em] = range.to.slice(0, 7).split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return out;
}

const add = (map: Map<string, number>, key: string, amount: number) => map.set(key, (map.get(key) || 0) + amount);
const ranked = (map: Map<string, number>) =>
  [...map.entries()].map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount);
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const fullName = (u?: { firstName?: string | null; lastName?: string | null } | null) =>
  `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim();
const classLabel = (s?: { name?: string | null; class?: { name?: string | null } | null } | null) =>
  s?.class?.name ? `${s.class.name}${s.name ? `-${s.name}` : ''}` : 'Unknown';

/**
 * Where a fee rupee came from. Schools name fee types freely ("Titution fee",
 * "ADMISSION", "Registraion", "books fee", "Dress/Tie/Belt"), so the bucket is
 * read from the fee-type name; transport billed through a route carries a
 * synthetic `TRANSPORT:<routeId>` id. Anything unmatched is school fee.
 */
export const FEE_CATEGORIES = [
  { key: 'school', label: 'School fee' },
  { key: 'transport', label: 'Transport' },
  { key: 'admission', label: 'Admission' },
  { key: 'books', label: 'Books & Uniform' },
] as const;
export type FeeCategory = (typeof FEE_CATEGORIES)[number]['key'];

export function feeCategory(feeTypeId?: string | null, name?: string | null): FeeCategory {
  const n = name || '';
  if (feeTypeId?.startsWith('TRANSPORT:') || /transport|\bbus\b|\bvan\b|conveyance/i.test(n)) return 'transport';
  if (/admission|regist|prospectus/i.test(n)) return 'admission';
  if (/book|dress|uniform|\btie\b|belt|stationer|\bkit\b|i'?d\s*card|copies/i.test(n)) return 'books';
  return 'school';
}

const emptyCategories = (): Record<FeeCategory, number> => ({ school: 0, transport: 0, admission: 0, books: 0 });
const categoryList = (c: Record<FeeCategory, number>) =>
  FEE_CATEGORIES.map((x) => ({ key: x.key, name: x.label, amount: c[x.key] }));

/** Class order the school set (classSequence), then name — "Nursery" before "1". */
const byClassOrder = (a: { seq?: number | null; name: string }, b: { seq?: number | null; name: string }) =>
  (a.seq ?? 9999) - (b.seq ?? 9999) || a.name.localeCompare(b.name, undefined, { numeric: true });

const FEE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Oct-2026" for today — the month label format the fee engine uses. */
const currentFeeMonth = () => {
  const [y, m] = istDay(new Date()).split('-').map(Number);
  return `${FEE_MONTHS[m - 1]}-${y}`;
};

/** A salary row's money date: when it was paid, else when it was recorded. */
const salaryDate = (s: { paidDate: Date | null; createdAt: Date }) => s.paidDate ?? s.createdAt;

/** Attendance marks by status for a student, a person, a class or a day. */
type AttCounts = { present: number; absent: number; late: number; leave: number; halfDay: number; total: number };
const blankCounts = (): AttCounts => ({ present: 0, absent: 0, late: 0, leave: 0, halfDay: 0, total: 0 });
const tally = (c: AttCounts, status: string, n: number) => {
  if (status === 'PRESENT') c.present += n;
  else if (status === 'ABSENT') c.absent += n;
  else if (status === 'LATE') c.late += n;
  else if (status === 'LEAVE') c.leave += n;
  else if (status === 'HALF_DAY') c.halfDay += n;
  c.total += n;
};
const addCounts = (into: AttCounts, c: AttCounts) => {
  into.present += c.present; into.absent += c.absent; into.late += c.late;
  into.leave += c.leave; into.halfDay += c.halfDay; into.total += c.total;
};
// PRESENT and LATE count as attended — the Student Profile / mobile rule.
const attendedRate = (c: AttCounts) => pct(c.present + c.late, c.total);

/**
 * Ids of the students in a class, for money reports narrowed to one class.
 * FeePayment carries only a studentId, so a class filter goes through these.
 */
async function classStudentIds(schoolId: string, classId: string) {
  const rows = await db.student.findMany({ where: { schoolId, section: { classId } }, select: { id: true } });
  return rows.map((r) => r.id);
}

/** Run async jobs a few at a time so one big report cannot flood the pool. */
async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

export class ReportsService {
  // ── Income ──────────────────────────────────────────────────────────────────
  async income(schoolId: string, range: Range, classId?: string) {
    // For one class: only its students' fee rows. Office income is not tied to
    // a class, so a class report leaves it out.
    const inClass = classId ? { studentId: { in: await classStudentIds(schoolId, classId) } } : {};
    const [fees, others, concession] = await Promise.all([
      db.feePayment.findMany({
        where: { schoolId, kind: 'PAID', ...inClass, paidDate: { gte: range.gte, lte: range.lte } },
        select: { id: true, studentId: true, feeTypeId: true, feeTypeName: true, month: true, amount: true, paidDate: true, receiptNo: true, mode: true },
        orderBy: { paidDate: 'desc' },
      }),
      classId
        ? Promise.resolve([] as any[])
        : db.transaction.findMany({
            where: { schoolId, deletedAt: null, type: 'INCOME', date: { gte: range.gte, lte: range.lte } },
            include: { account: { select: { name: true, type: true } }, voucherHead: { select: { name: true } } },
            orderBy: { date: 'desc' },
          }),
      // A concession is dated by when it was granted.
      db.feePayment.aggregate({
        where: { schoolId, kind: 'DISCOUNT', ...inClass, createdAt: { gte: range.gte, lte: range.lte } },
        _sum: { amount: true },
        _count: true,
      }),
    ]);

    // FeePayment has no relation to Student, so names and classes are joined here.
    const studentIds = [...new Set(fees.map((p) => p.studentId))];
    const students = studentIds.length
      ? await db.student.findMany({
          where: { schoolId, id: { in: studentIds } },
          select: {
            id: true, rollNumber: true, fatherName: true,
            user: { select: { firstName: true, lastName: true } },
            section: { select: { name: true, class: { select: { name: true } } } },
          },
        })
      : [];
    const sMap = new Map(students.map((s) => [s.id, s]));

    const months = monthsIn(range);
    const monthly = new Map(months.map((m) => [m, { month: m, fee: 0, other: 0 }]));
    const byFeeType = new Map<string, number>();
    const feeTypeStats = new Map<string, { name: string; category: FeeCategory; amount: number; lines: number; students: Set<string> }>();
    const byMode = new Map<string, number>();
    const byClass = new Map<string, number>();
    const byHead = new Map<string, number>();
    const byDay = new Map<string, { date: string; fee: number; other: number }>();
    const receipts = new Map<string, any>();
    const categories = emptyCategories();
    let fee = 0;

    for (const p of fees) {
      const amt = N(p.amount);
      fee += amt;
      categories[feeCategory(p.feeTypeId, p.feeTypeName)] += amt;
      const s = sMap.get(p.studentId);
      const cls = classLabel(s?.section);
      const day = istDay(p.paidDate);
      monthly.get(istMonth(p.paidDate))!.fee += amt;
      add(byFeeType, p.feeTypeName || 'Other', amt);
      const ft = feeTypeStats.get(p.feeTypeName || 'Other') || {
        name: p.feeTypeName || 'Other', category: feeCategory(p.feeTypeId, p.feeTypeName), amount: 0, lines: 0, students: new Set<string>(),
      };
      ft.amount += amt;
      ft.lines++;
      ft.students.add(p.studentId);
      feeTypeStats.set(ft.name, ft);
      add(byMode, p.mode || 'CASH', amt);
      add(byClass, cls, amt);
      const d = byDay.get(day) || { date: day, fee: 0, other: 0 };
      d.fee += amt;
      byDay.set(day, d);

      // One receipt can carry several fee lines; it is one row in the register.
      // The student is part of the key because a receipt number alone is not
      // unique (a reverted number can be reissued to another student).
      const key = `${p.receiptNo || p.id}|${p.studentId}`;
      const r = receipts.get(key) || {
        receiptNo: p.receiptNo || '—',
        date: p.paidDate,
        studentId: p.studentId,
        studentName: s ? fullName(s.user) : 'Student',
        rollNumber: s?.rollNumber ?? '',
        fatherName: s?.fatherName ?? '',
        className: cls,
        mode: p.mode || 'CASH',
        amount: 0,
        items: [] as string[],
      };
      r.amount += amt;
      r.items.push(p.month ? `${p.feeTypeName || 'Fee'} (${p.month})` : p.feeTypeName || 'Fee');
      receipts.set(key, r);
    }

    let other = 0;
    const otherIncome = others.map((t) => {
      const amt = N(t.amount);
      other += amt;
      const head = t.voucherHead?.name || 'Other income';
      monthly.get(istMonth(t.date))!.other += amt;
      add(byHead, head, amt);
      const day = istDay(t.date);
      const d = byDay.get(day) || { date: day, fee: 0, other: 0 };
      d.other += amt;
      byDay.set(day, d);
      return {
        id: t.id, date: t.date, head, account: t.account?.name ?? '', accountType: t.account?.type ?? '',
        description: t.description ?? '', reference: t.reference ?? '', amount: amt,
      };
    });

    return {
      range: { from: range.from, to: range.to },
      totals: {
        total: fee + other,
        fee,
        other,
        receipts: receipts.size,
        otherEntries: others.length,
        concession: N(concession._sum.amount),
        concessionEntries: concession._count,
        ...categories,
      },
      byCategory: categoryList(categories),
      monthly: [...monthly.values()].map((m) => ({ ...m, total: m.fee + m.other })),
      byFeeType: ranked(byFeeType),
      // The same split with how many fee lines and students paid each type.
      feeTypes: [...feeTypeStats.values()]
        .map((t) => ({ name: t.name, category: t.category, amount: t.amount, payments: t.lines, students: t.students.size }))
        .sort((a, b) => b.amount - a.amount),
      byMode: ranked(byMode),
      byClass: ranked(byClass),
      byHead: ranked(byHead),
      byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
      receipts: [...receipts.values()].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
      otherIncome,
    };
  }

  // ── Expense ─────────────────────────────────────────────────────────────────
  async expense(schoolId: string, range: Range) {
    const [salaries, office, pending] = await Promise.all([
      db.salaryPayment.findMany({
        where: {
          schoolId, deletedAt: null, status: 'PAID',
          OR: [
            { paidDate: { gte: range.gte, lte: range.lte } },
            { paidDate: null, createdAt: { gte: range.gte, lte: range.lte } },
          ],
        },
        include: {
          employee: {
            select: {
              employeeCode: true,
              user: { select: { firstName: true, lastName: true } },
              department: { select: { name: true } },
              designation: { select: { name: true } },
            },
          },
        },
      }),
      db.transaction.findMany({
        where: { schoolId, deletedAt: null, type: 'EXPENSE', date: { gte: range.gte, lte: range.lte } },
        include: { account: { select: { name: true, type: true } }, voucherHead: { select: { name: true } } },
        orderBy: { date: 'desc' },
      }),
      // Saved but not yet disbursed — a liability, not money spent.
      db.salaryPayment.aggregate({
        where: { schoolId, deletedAt: null, status: 'PENDING' },
        _sum: { totalAmount: true },
        _count: true,
      }),
    ]);

    const months = monthsIn(range);
    const monthly = new Map(months.map((m) => [m, { month: m, salary: 0, office: 0 }]));
    const byHead = new Map<string, number>();
    const byDepartment = new Map<string, { name: string; amount: number; staff: Set<string> }>();
    const byAccount = new Map<string, number>();

    let salary = 0;
    const salaryRows = salaries
      .map((s) => {
        const amt = N(s.totalAmount);
        const when = salaryDate(s);
        salary += amt;
        monthly.get(istMonth(when))!.salary += amt;
        const dept = s.employee?.department?.name || 'No department';
        const d = byDepartment.get(dept) || { name: dept, amount: 0, staff: new Set<string>() };
        d.amount += amt;
        d.staff.add(s.employeeId);
        byDepartment.set(dept, d);
        const period = [...s.months].sort((a, b) => a - b).map((m) => FEE_MONTHS[m - 1]).join(', ');
        return {
          id: s.id,
          date: when,
          employee: fullName(s.employee?.user),
          employeeCode: s.employee?.employeeCode ?? '',
          department: dept,
          designation: s.employee?.designation?.name ?? '',
          period: period ? `${period} ${s.year}` : String(s.year),
          monthCount: s.monthCount,
          mode: s.paymentMode,
          amount: amt,
        };
      })
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    if (salary > 0) byHead.set('Staff Salary', salary);

    let officeTotal = 0;
    const officeRows = office.map((t) => {
      const amt = N(t.amount);
      officeTotal += amt;
      const head = t.voucherHead?.name || 'Other expense';
      monthly.get(istMonth(t.date))!.office += amt;
      add(byHead, head, amt);
      add(byAccount, t.account?.name || 'Account', amt);
      return {
        id: t.id, date: t.date, head, account: t.account?.name ?? '', accountType: t.account?.type ?? '',
        description: t.description ?? '', reference: t.reference ?? '', amount: amt,
      };
    });

    // Payroll and Office Accounting are separate ledgers. If a school ALSO books
    // salary as an office expense, the same money appears twice — say so rather
    // than silently doubling the figure.
    const salaryLikeHead = salary > 0
      ? ranked(byHead).find((h) => h.name !== 'Staff Salary' && /salar|vetan|payroll|wages/i.test(h.name))
      : undefined;

    return {
      range: { from: range.from, to: range.to },
      totals: {
        total: salary + officeTotal,
        salary,
        office: officeTotal,
        salaryEntries: salaries.length,
        officeEntries: office.length,
        pendingSalary: N(pending._sum.totalAmount),
        pendingSalaryEntries: pending._count,
      },
      monthly: [...monthly.values()].map((m) => ({ ...m, total: m.salary + m.office })),
      byHead: ranked(byHead),
      byDepartment: [...byDepartment.values()]
        .map((d) => ({ name: d.name, amount: d.amount, staff: d.staff.size }))
        .sort((a, b) => b.amount - a.amount),
      byAccount: ranked(byAccount),
      salaries: salaryRows,
      office: officeRows,
      warnings: salaryLikeHead
        ? [{
            code: 'POSSIBLE_SALARY_DUPLICATE',
            head: salaryLikeHead.name,
            amount: salaryLikeHead.amount,
          }]
        : [],
    };
  }

  // ── Income vs expense ───────────────────────────────────────────────────────
  /**
   * With a class, income is that class's fee only; expense and the account
   * books stay school-wide (they are not kept per class) and `scope` says so.
   */
  async financial(schoolId: string, range: Range, classId?: string) {
    const [inc, exp, accounts] = await Promise.all([
      this.income(schoolId, range, classId),
      this.expense(schoolId, range),
      accountingService.listAccounts(schoolId),
    ]);
    const expByMonth = new Map(exp.monthly.map((m) => [m.month, m]));
    const monthly = inc.monthly.map((m) => {
      const e = expByMonth.get(m.month)!;
      return {
        month: m.month,
        fee: m.fee,
        otherIncome: m.other,
        income: m.total,
        salary: e.salary,
        officeExpense: e.office,
        expense: e.total,
        net: m.total - e.total,
      };
    });
    return {
      range: inc.range,
      scope: classId ? 'class' : 'school',
      totals: {
        income: inc.totals.total,
        fee: inc.totals.fee,
        otherIncome: inc.totals.other,
        expense: exp.totals.total,
        salary: exp.totals.salary,
        officeExpense: exp.totals.office,
        net: inc.totals.total - exp.totals.total,
        concession: inc.totals.concession,
        pendingSalary: exp.totals.pendingSalary,
      },
      monthly,
      incomeByHead: [
        ...inc.byCategory.filter((c) => c.amount > 0).map(({ name, amount }) => ({ name, amount })),
        ...inc.byHead,
      ].sort((a, b) => b.amount - a.amount),
      expenseByHead: exp.byHead,
      // All-time balances of the Office Accounting books. Fee collections are
      // not posted into these accounts, so they are reported separately above.
      accounts: accounts.map((a: any) => ({
        id: a.id, name: a.name, type: a.type, openingBalance: N(a.openingBalance), balance: N(a.currentBalance),
      })),
      warnings: exp.warnings,
    };
  }

  // ── Fee dues ────────────────────────────────────────────────────────────────
  /**
   * Class-wise fee position and the defaulter list, built entirely from the
   * payments ledger engine:
   *   - session figures (fee, paid, remaining) from exportClassFees — the whole
   *     session, including months that are not due yet;
   *   - "due till <month>" from classMonthlyDues — only installments whose
   *     month has arrived, which is what a defaulter actually owes today.
   * Students who have left are not billed after leaving, so they are excluded
   * from the overdue list exactly as they are from demand bills.
   */
  async feesDue(schoolId: string, month?: string, classId?: string) {
    const asOf = month && /^[A-Z][a-z]{2}-\d{4}$/.test(month) ? month : currentFeeMonth();
    const classes = await db.class.findMany({
      where: { schoolId, deletedAt: null, ...(classId ? { id: classId } : {}) },
      select: { id: true, name: true, classSequence: true },
    });
    classes.sort((a, b) => byClassOrder({ seq: a.classSequence, name: a.name }, { seq: b.classSequence, name: b.name }));

    const perClass = await inBatches(classes, 4, async (c) => {
      const [session, dues] = await Promise.all([
        paymentsService.exportClassFees(schoolId, c.id),
        paymentsService.classMonthlyDues(schoolId, c.id, asOf),
      ]);
      return { c, session, dues };
    });

    const totals = { students: 0, sessionFee: 0, collected: 0, remaining: 0, overdue: 0, defaulters: 0 };
    const defaulters: any[] = [];
    const classRows = perClass.map(({ c, session, dues }) => {
      const sessionFee = session.reduce((s, r) => s + N(r.expected), 0);
      const collected = session.reduce((s, r) => s + N(r.paid), 0);
      const remaining = session.reduce((s, r) => s + N(r.due), 0);
      let overdue = 0;
      let count = 0;
      const sessionById = new Map(session.map((r) => [r.studentId, r]));
      for (const d of dues) {
        if (d.totalDue <= 0) continue;
        overdue += d.totalDue;
        count++;
        const s = sessionById.get(d.studentId);
        defaulters.push({
          studentId: d.studentId,
          classId: c.id,
          name: d.name,
          rollNumber: d.rollNumber,
          regId: d.regId,
          className: d.class,
          fatherName: d.fatherName,
          phone: d.phone,
          previousDue: d.previousDue,
          currentDue: d.currentDue,
          overdue: d.totalDue,
          sessionFee: N(s?.expected),
          paid: N(s?.paid),
        });
      }
      totals.students += session.length;
      totals.sessionFee += sessionFee;
      totals.collected += collected;
      totals.remaining += remaining;
      totals.overdue += overdue;
      totals.defaulters += count;
      return {
        classId: c.id, className: c.name, students: session.length,
        sessionFee, collected, remaining, overdue, defaulters: count,
        collectionRate: pct(collected, sessionFee),
      };
    });

    defaulters.sort((a, b) => b.overdue - a.overdue);
    return {
      asOf,
      totals: { ...totals, collectionRate: pct(totals.collected, totals.sessionFee) },
      classes: classRows.filter((r) => r.students > 0),
      defaulters,
    };
  }

  // ── Attendance ──────────────────────────────────────────────────────────────
  async attendance(schoolId: string, range: Range, opts: { classId?: string; threshold?: number } = {}) {
    const threshold = Number.isFinite(opts.threshold) ? Math.min(100, Math.max(1, Number(opts.threshold))) : 75;
    const students = await db.student.findMany({
      where: { schoolId, deletedAt: null, ...(opts.classId ? { section: { classId: opts.classId } } : {}) },
      select: {
        id: true, rollNumber: true, fatherName: true, isActive: true,
        user: { select: { firstName: true, lastName: true, phone: true } },
        section: { select: { id: true, name: true, class: { select: { id: true, name: true, classSequence: true } } } },
      },
    });
    const ids = students.map((s) => s.id);
    // Always restrict to current students, so the daily trend and the per-class
    // table count exactly the same rows.
    const where = { schoolId, date: { gte: range.gte, lte: range.lte }, studentId: { in: ids } };

    const [perStudent, perDay, staff] = await Promise.all([
      ids.length ? db.studentAttendance.groupBy({ by: ['studentId', 'status'], where, _count: true }) : Promise.resolve([] as any[]),
      ids.length ? db.studentAttendance.groupBy({ by: ['date', 'status'], where, _count: true }) : Promise.resolve([] as any[]),
      opts.classId
        ? Promise.resolve([] as any[])
        : db.employeeAttendance.groupBy({ by: ['status'], where: { schoolId, date: { gte: range.gte, lte: range.lte } }, _count: true }),
    ]);

    const counts = new Map<string, AttCounts>();
    for (const r of perStudent) {
      const c = counts.get(r.studentId) || blankCounts();
      tally(c, r.status, r._count);
      counts.set(r.studentId, c);
    }

    const totals = blankCounts();
    const sections = new Map<string, any>();
    const studentRows = students
      .map((s) => {
        const c = counts.get(s.id) || blankCounts();
        totals.present += c.present; totals.absent += c.absent; totals.late += c.late;
        totals.leave += c.leave; totals.halfDay += c.halfDay; totals.total += c.total;
        const key = s.section?.id || 'none';
        const sec = sections.get(key) || {
          sectionId: s.section?.id ?? null,
          className: s.section?.class?.name ?? 'Unknown',
          section: s.section?.name ?? '',
          seq: s.section?.class?.classSequence ?? null,
          students: 0, recorded: 0, ...blankCounts(),
        };
        sec.students++;
        if (c.total) sec.recorded++;
        sec.present += c.present; sec.absent += c.absent; sec.late += c.late;
        sec.leave += c.leave; sec.halfDay += c.halfDay; sec.total += c.total;
        sections.set(key, sec);
        return {
          studentId: s.id,
          name: fullName(s.user),
          rollNumber: s.rollNumber,
          fatherName: s.fatherName ?? '',
          phone: s.user?.phone ?? '',
          className: classLabel(s.section),
          isActive: s.isActive !== false,
          ...c,
          pct: attendedRate(c),
        };
      })
      .filter((r) => r.total > 0);

    const daily = new Map<string, AttCounts>();
    for (const r of perDay) {
      const day = istDay(r.date);
      const c = daily.get(day) || blankCounts();
      tally(c, r.status, r._count);
      daily.set(day, c);
    }

    const staffCounts = blankCounts();
    for (const r of staff) tally(staffCounts, r.status, r._count);

    return {
      range: { from: range.from, to: range.to },
      threshold,
      totals: {
        ...totals,
        pct: attendedRate(totals),
        students: studentRows.length,
        markedDays: daily.size,
      },
      classes: [...sections.values()]
        .filter((s) => s.total > 0)
        .sort((a, b) => byClassOrder({ seq: a.seq, name: a.className }, { seq: b.seq, name: b.className }) || a.section.localeCompare(b.section))
        .map(({ seq, ...s }) => ({ ...s, pct: attendedRate(s) })),
      daily: [...daily.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, c]) => ({ date, attended: c.present + c.late, absent: c.absent, leave: c.leave, total: c.total, pct: attendedRate(c) })),
      lowAttendance: studentRows.filter((r) => r.pct < threshold).sort((a, b) => a.pct - b.pct),
      students: studentRows.sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }) || a.name.localeCompare(b.name)),
      staff: { ...staffCounts, pct: attendedRate(staffCounts) },
    };
  }

  // ── Exams ───────────────────────────────────────────────────────────────────
  /** Exams for the picker, newest first, with how many marks each one holds. */
  async examList(schoolId: string) {
    const [exams, counts] = await Promise.all([
      db.exam.findMany({
        where: { schoolId, deletedAt: null },
        select: {
          id: true, name: true, type: true, status: true, startDate: true, endDate: true,
          academicYear: { select: { id: true, name: true, isActive: true } },
        },
        orderBy: { startDate: 'desc' },
      }),
      db.studentMark.groupBy({ by: ['examId'], where: { schoolId }, _count: true }),
    ]);
    const marks = new Map(counts.map((c) => [c.examId, c._count]));
    return exams.map((e) => ({
      id: e.id, name: e.name, type: e.type, status: e.status, startDate: e.startDate, endDate: e.endDate,
      session: e.academicYear?.name ?? '', sessionId: e.academicYear?.id ?? '', sessionActive: !!e.academicYear?.isActive,
      marks: marks.get(e.id) ?? 0,
    }));
  }

  async exam(schoolId: string, examId: string, classId?: string) {
    const exam = await db.exam.findFirst({
      where: { id: examId, schoolId, deletedAt: null },
      select: { id: true, name: true, type: true, status: true, startDate: true, endDate: true },
    });
    if (!exam) throw new Error('Exam not found');

    const marks = await db.studentMark.findMany({
      where: { schoolId, examId },
      select: { studentId: true, subjectId: true, marks: true },
    });
    const studentIds = [...new Set(marks.map((m) => m.studentId))];
    const subjectIds = [...new Set(marks.map((m) => m.subjectId))];

    const [students, subjects, schedules, examSubjects, scale] = await Promise.all([
      studentIds.length
        ? db.student.findMany({
            where: { schoolId, id: { in: studentIds }, ...(classId ? { section: { classId } } : {}) },
            select: {
              id: true, rollNumber: true, fatherName: true,
              user: { select: { firstName: true, lastName: true } },
              section: { select: { id: true, name: true, classId: true, class: { select: { name: true, classSequence: true } } } },
            },
          })
        : Promise.resolve([] as any[]),
      subjectIds.length
        ? db.subject.findMany({
            where: { schoolId, id: { in: subjectIds } },
            select: { id: true, name: true, displayOrder: true, totalMarks: true, passingMarks: true },
          })
        : Promise.resolve([] as any[]),
      db.examSchedule.findMany({
        where: { schoolId, examId },
        select: { classId: true, subjectId: true, maxMarks: true, minMarks: true },
        orderBy: { createdAt: 'asc' },
      }),
      db.examSubject.findMany({ where: { examId }, select: { subjectId: true, totalMarks: true, passingMarks: true } }),
      db.gradingScale.findMany({ where: { schoolId }, orderBy: { minPercent: 'desc' } }),
    ]);

    const subjectById = new Map(subjects.map((s: any) => [s.id, s]));
    // First schedule row per class+subject wins, as in Result Management.
    const sched = new Map<string, { maxMarks: number; minMarks: number }>();
    for (const s of schedules) {
      const k = `${s.classId}|${s.subjectId}`;
      if (!sched.has(k)) sched.set(k, s);
    }
    const examSubj = new Map(examSubjects.map((e) => [e.subjectId, e]));
    const limits = (cls: string, subjectId: string) => {
      const s = sched.get(`${cls}|${subjectId}`);
      if (s) return { max: s.maxMarks, pass: s.minMarks };
      const e = examSubj.get(subjectId);
      if (e) return { max: e.totalMarks, pass: e.passingMarks };
      const sub: any = subjectById.get(subjectId);
      return { max: sub?.totalMarks ?? 100, pass: sub?.passingMarks ?? 33 };
    };
    // School's own scale first; built-in bands when none is configured — the
    // same rule as Exam Management's gradeForPercentage.
    const gradeFor = (p: number) => {
      if (scale.length) {
        const band = scale.find((g) => p >= g.minPercent && p <= g.maxPercent);
        return band?.grade ?? scale[scale.length - 1].grade;
      }
      return p >= 90 ? 'A' : p >= 80 ? 'B' : p >= 70 ? 'C' : p >= 60 ? 'D' : p >= 50 ? 'E' : 'F';
    };

    const studentById = new Map(students.map((s: any) => [s.id, s]));
    const perStudent = new Map<string, { obtained: number; max: number; failed: string[]; subjects: number }>();
    const perSubject = new Map<string, { scores: number[]; pcts: number[]; passed: number }>();

    for (const m of marks) {
      const s: any = studentById.get(m.studentId);
      if (!s) continue; // outside the class filter, or no longer a student
      const lim = limits(s.section?.classId, m.subjectId);
      const st = perStudent.get(m.studentId) || { obtained: 0, max: 0, failed: [], subjects: 0 };
      st.obtained += m.marks;
      st.max += lim.max;
      st.subjects++;
      const subjName = (subjectById.get(m.subjectId) as any)?.name ?? 'Subject';
      if (m.marks < lim.pass) st.failed.push(subjName);
      perStudent.set(m.studentId, st);

      const sb = perSubject.get(m.subjectId) || { scores: [], pcts: [], passed: 0 };
      sb.scores.push(m.marks);
      sb.pcts.push(lim.max ? (m.marks / lim.max) * 100 : 0);
      if (m.marks >= lim.pass) sb.passed++;
      perSubject.set(m.subjectId, sb);
    }

    const rows = [...perStudent.entries()].map(([id, st]) => {
      const s: any = studentById.get(id);
      const p = st.max ? Math.round((st.obtained / st.max) * 1000) / 10 : 0;
      return {
        studentId: id,
        name: fullName(s.user),
        rollNumber: s.rollNumber,
        fatherName: s.fatherName ?? '',
        sectionId: s.section?.id ?? '',
        className: classLabel(s.section),
        seq: s.section?.class?.classSequence ?? null,
        subjects: st.subjects,
        obtained: st.obtained,
        max: st.max,
        pct: p,
        grade: gradeFor(Math.round(p)),
        result: st.failed.length ? 'FAIL' : 'PASS',
        failedSubjects: st.failed,
        rank: 0,
      };
    });

    // Rank inside each section; equal percentages share a rank (1, 2, 2, 4).
    const bySection = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = bySection.get(r.sectionId) || [];
      list.push(r);
      bySection.set(r.sectionId, list);
    }
    for (const list of bySection.values()) {
      list.sort((a, b) => b.pct - a.pct);
      list.forEach((r, i) => { r.rank = i > 0 && list[i - 1].pct === r.pct ? list[i - 1].rank : i + 1; });
    }

    const classes = [...bySection.values()]
      .map((list) => {
        const passed = list.filter((r) => r.result === 'PASS').length;
        return {
          sectionId: list[0].sectionId,
          className: list[0].className,
          seq: list[0].seq,
          appeared: list.length,
          passed,
          failed: list.length - passed,
          passPct: pct(passed, list.length),
          avgPct: Math.round((list.reduce((s, r) => s + r.pct, 0) / list.length) * 10) / 10,
          highestPct: list[0].pct,
          topper: list[0].name,
        };
      })
      .sort((a, b) => byClassOrder({ seq: a.seq, name: a.className }, { seq: b.seq, name: b.className }))
      .map(({ seq, ...c }) => c);

    const subjectRows = [...perSubject.entries()]
      .map(([id, sb]) => {
        const sub: any = subjectById.get(id);
        return {
          subjectId: id,
          name: sub?.name ?? 'Subject',
          order: sub?.displayOrder ?? 0,
          appeared: sb.scores.length,
          avgPct: Math.round((sb.pcts.reduce((a, b) => a + b, 0) / sb.pcts.length) * 10) / 10,
          highest: Math.max(...sb.scores),
          lowest: Math.min(...sb.scores),
          passPct: pct(sb.passed, sb.scores.length),
        };
      })
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
      .map(({ order, ...s }) => s);

    const gradeCounts = new Map<string, number>();
    for (const r of rows) gradeCounts.set(r.grade, (gradeCounts.get(r.grade) || 0) + 1);
    const gradeOrder = scale.length ? scale.map((g) => g.grade) : ['A', 'B', 'C', 'D', 'E', 'F'];
    const grades = gradeOrder
      .map((g) => ({ grade: g, count: gradeCounts.get(g) || 0 }))
      .concat([...gradeCounts.entries()].filter(([g]) => !gradeOrder.includes(g)).map(([grade, count]) => ({ grade, count })));

    const passed = rows.filter((r) => r.result === 'PASS').length;
    const sorted = [...rows].sort((a, b) => b.pct - a.pct);
    const strip = ({ seq, sectionId, ...r }: any) => r;

    return {
      exam,
      totals: {
        appeared: rows.length,
        passed,
        failed: rows.length - passed,
        passPct: pct(passed, rows.length),
        avgPct: rows.length ? Math.round((rows.reduce((s, r) => s + r.pct, 0) / rows.length) * 10) / 10 : 0,
        highestPct: sorted[0]?.pct ?? 0,
      },
      classes,
      subjects: subjectRows,
      grades,
      toppers: sorted.slice(0, 10).map(strip),
      students: rows
        .sort((a, b) => byClassOrder({ seq: a.seq, name: a.className }, { seq: b.seq, name: b.className }) || a.rank - b.rank)
        .map(strip),
    };
  }

  // ── Exams of a session ──────────────────────────────────────────────────────
  /**
   * Every exam of a session side by side, for one class or the whole school:
   * each exam's average and pass rate, the grade spread across them, subject
   * averages, and each student's percentage in every exam. Built on `exam()`,
   * so marks, pass marks and grades follow exactly the same rules.
   * `sessionId` "none" picks exams that belong to no session (older rows).
   */
  async examSummary(schoolId: string, sessionId?: string, classId?: string) {
    const exams = await db.exam.findMany({
      where: {
        schoolId, deletedAt: null,
        ...(sessionId === 'none' ? { academicYearId: null } : sessionId ? { academicYearId: sessionId } : {}),
      },
      select: { id: true, name: true, type: true, startDate: true, endDate: true },
      orderBy: { startDate: 'asc' },
    });
    const [reports, enrolled] = await Promise.all([
      inBatches(exams, 3, (e) => this.exam(schoolId, e.id, classId)),
      db.student.count({ where: { schoolId, deletedAt: null, isActive: true, ...(classId ? { section: { classId } } : {}) } }),
    ]);
    const done = exams.map((e, i) => ({ e, r: reports[i] })).filter(({ r }) => r.totals.appeared > 0);
    const r1 = (n: number) => Math.round(n * 10) / 10;

    const gradeOrder: string[] = [];
    const grades = new Map<string, number>();
    const subjects = new Map<string, { name: string; appeared: number; pctSum: number; passed: number }>();
    const students = new Map<string, any>();
    let results = 0, passed = 0, pctSum = 0;

    for (const { e, r } of done) {
      results += r.totals.appeared;
      passed += r.totals.passed;
      pctSum += r.totals.avgPct * r.totals.appeared;
      for (const g of r.grades) {
        if (!gradeOrder.includes(g.grade)) gradeOrder.push(g.grade);
        add(grades, g.grade, g.count);
      }
      for (const sb of r.subjects) {
        const acc = subjects.get(sb.name) || { name: sb.name, appeared: 0, pctSum: 0, passed: 0 };
        acc.appeared += sb.appeared;
        acc.pctSum += sb.avgPct * sb.appeared;
        acc.passed += Math.round((sb.passPct / 100) * sb.appeared);
        subjects.set(sb.name, acc);
      }
      for (const st of r.students) {
        const row = students.get(st.studentId) || {
          studentId: st.studentId, name: st.name, rollNumber: st.rollNumber, className: st.className,
          exams: 0, pctSum: 0, best: 0, passed: 0, failed: 0, byExam: {} as Record<string, { pct: number; grade: string; result: string }>,
        };
        row.exams++;
        row.pctSum += st.pct;
        row.best = Math.max(row.best, st.pct);
        if (st.result === 'PASS') row.passed++; else row.failed++;
        row.byExam[e.id] = { pct: st.pct, grade: st.grade, result: st.result };
        students.set(st.studentId, row);
      }
    }

    const studentRows = [...students.values()]
      .map(({ pctSum: sum, ...row }) => ({ ...row, avgPct: r1(sum / row.exams) }))
      .sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }) || b.avgPct - a.avgPct);

    return {
      totals: {
        enrolled,
        students: students.size,
        exams: done.length,
        examsWithoutMarks: exams.length - done.length,
        results,
        avgPct: results ? r1(pctSum / results) : 0,
        passPct: pct(passed, results),
        passed,
        failed: results - passed,
      },
      exams: done.map(({ e, r }) => ({
        examId: e.id, name: e.name, type: e.type, startDate: e.startDate, endDate: e.endDate,
        appeared: r.totals.appeared, passed: r.totals.passed, failed: r.totals.failed,
        passPct: r.totals.passPct, avgPct: r.totals.avgPct, highestPct: r.totals.highestPct,
        topper: r.toppers[0]?.name ?? '',
      })),
      grades: gradeOrder.map((grade) => ({ grade, count: grades.get(grade) || 0 })),
      subjects: [...subjects.values()]
        .map((x) => ({ name: x.name, appeared: x.appeared, avgPct: r1(x.pctSum / x.appeared), passPct: pct(x.passed, x.appeared) }))
        .sort((a, b) => b.avgPct - a.avgPct),
      students: studentRows,
      toppers: [...studentRows].sort((a, b) => b.avgPct - a.avgPct).slice(0, 10),
    };
  }

  // ── Students ────────────────────────────────────────────────────────────────
  async students(schoolId: string, range: Range, classId?: string) {
    const students = await db.student.findMany({
      where: { schoolId, deletedAt: null, ...(classId ? { section: { classId } } : {}) },
      select: {
        id: true, gender: true, category: true, isActive: true, admissionDate: true, leftDate: true,
        admissionNumber: true, registrationNo: true, fatherName: true, rollNumber: true,
        transportAllotted: true, hostelAllotted: true,
        user: { select: { firstName: true, lastName: true, phone: true } },
        section: { select: { id: true, name: true, class: { select: { name: true, classSequence: true } } } },
      },
    });

    const gender = (g?: string | null) => (/^m/i.test(g || '') ? 'boys' : /^f/i.test(g || '') ? 'girls' : 'other');
    const inRange = (d?: Date | null) => !!d && d >= range.gte && d <= range.lte;

    const totals = { total: 0, boys: 0, girls: 0, other: 0, left: 0, newAdmissions: 0, leftInRange: 0, transport: 0, hostel: 0 };
    const sections = new Map<string, any>();
    const byCategory = new Map<string, number>();
    const admissions: any[] = [];
    const leavers: any[] = [];

    for (const s of students) {
      const row = {
        studentId: s.id,
        name: fullName(s.user),
        admissionNo: s.admissionNumber || s.registrationNo || '',
        rollNumber: s.rollNumber,
        className: classLabel(s.section),
        fatherName: s.fatherName ?? '',
        phone: s.user?.phone ?? '',
        gender: s.gender,
        admissionDate: s.admissionDate,
        leftDate: s.leftDate,
      };
      if (inRange(s.admissionDate)) { totals.newAdmissions++; admissions.push(row); }
      if (s.isActive === false) {
        totals.left++;
        if (inRange(s.leftDate)) { totals.leftInRange++; leavers.push(row); }
        continue;
      }

      const g = gender(s.gender);
      totals.total++;
      totals[g]++;
      if (s.transportAllotted) totals.transport++;
      if (s.hostelAllotted) totals.hostel++;
      add(byCategory, s.category?.trim() || 'Not set', 1);

      const key = s.section?.id || 'none';
      const sec = sections.get(key) || {
        sectionId: s.section?.id ?? null,
        className: s.section?.class?.name ?? 'Unknown',
        section: s.section?.name ?? '',
        seq: s.section?.class?.classSequence ?? null,
        total: 0, boys: 0, girls: 0, other: 0, newAdmissions: 0,
      };
      sec.total++;
      sec[g]++;
      if (inRange(s.admissionDate)) sec.newAdmissions++;
      sections.set(key, sec);
    }

    return {
      range: { from: range.from, to: range.to },
      totals,
      classes: [...sections.values()]
        .sort((a, b) => byClassOrder({ seq: a.seq, name: a.className }, { seq: b.seq, name: b.className }) || a.section.localeCompare(b.section))
        .map(({ seq, ...s }) => s),
      byCategory: [...byCategory.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      admissions: admissions.sort((a, b) => new Date(b.admissionDate).getTime() - new Date(a.admissionDate).getTime()),
      leavers: leavers.sort((a, b) => new Date(b.leftDate).getTime() - new Date(a.leftDate).getTime()),
    };
  }

  // ── Overview ────────────────────────────────────────────────────────────────
  /**
   * Headline numbers for the Reports home, from aggregate queries only — the
   * full reports carry registers and lists this page does not need. Fee dues
   * are left to their own report: they need the ledger engine per class.
   */
  async overview(schoolId: string, range: Range, classId?: string) {
    const dateRange = { gte: range.gte, lte: range.lte };
    // A class narrows the student side (fee, concession, attendance, students,
    // exams). Office income, salary and office expense are not kept per class:
    // other income is left out and expense stays school-wide (`scope` says so).
    const inClass = classId ? { studentId: { in: await classStudentIds(schoolId, classId) } } : {};
    const ofClass = classId ? { section: { classId } } : {};
    const [fee, other, office, salary, concession, attendance, active, admissions, exams] = await Promise.all([
      db.feePayment.groupBy({ by: ['feeTypeId', 'feeTypeName'], where: { schoolId, kind: 'PAID', ...inClass, paidDate: dateRange }, _sum: { amount: true } }),
      classId
        ? Promise.resolve({ _sum: { amount: null } })
        : db.transaction.aggregate({ where: { schoolId, deletedAt: null, type: 'INCOME', date: dateRange }, _sum: { amount: true } }),
      db.transaction.aggregate({ where: { schoolId, deletedAt: null, type: 'EXPENSE', date: dateRange }, _sum: { amount: true } }),
      db.salaryPayment.aggregate({
        where: {
          schoolId, deletedAt: null, status: 'PAID',
          OR: [{ paidDate: dateRange }, { paidDate: null, createdAt: dateRange }],
        },
        _sum: { totalAmount: true },
      }),
      db.feePayment.aggregate({ where: { schoolId, kind: 'DISCOUNT', ...inClass, createdAt: dateRange }, _sum: { amount: true } }),
      db.studentAttendance.groupBy({ by: ['status'], where: { schoolId, date: dateRange, ...(classId ? { student: ofClass } : {}) }, _count: true }),
      db.student.count({ where: { schoolId, deletedAt: null, isActive: true, ...ofClass } }),
      db.student.count({ where: { schoolId, deletedAt: null, ...ofClass, admissionDate: dateRange } }),
      db.exam.count({
        where: {
          schoolId, deletedAt: null, startDate: { lte: range.lte }, endDate: { gte: range.gte },
          ...(classId ? { schedules: { some: { classId } } } : {}),
        },
      }),
    ]);

    const categories = emptyCategories();
    for (const g of fee) categories[feeCategory(g.feeTypeId, g.feeTypeName)] += N(g._sum.amount);
    const feeTotal = Object.values(categories).reduce((a, b) => a + b, 0);
    const income = feeTotal + N(other._sum.amount);
    const expense = N(office._sum.amount) + N(salary._sum.totalAmount);
    const marked = attendance.reduce((s, r) => s + r._count, 0);
    const attended = attendance.filter((r) => r.status === 'PRESENT' || r.status === 'LATE').reduce((s, r) => s + r._count, 0);

    return {
      range: { from: range.from, to: range.to },
      scope: classId ? 'class' : 'school',
      income,
      fee: feeTotal,
      ...categories,
      byCategory: categoryList(categories),
      otherIncome: N(other._sum.amount),
      expense,
      salary: N(salary._sum.totalAmount),
      officeExpense: N(office._sum.amount),
      net: income - expense,
      concession: N(concession._sum.amount),
      attendancePct: pct(attended, marked),
      attendanceMarked: marked,
      activeStudents: active,
      newAdmissions: admissions,
      exams,
    };
  }

  // ── Dashboard v2: the day at a glance ───────────────────────────────────────
  /**
   * Head-counts and the day's figures for Dashboard v2's overview: today's
   * attendance (students and staff), admissions for today / yesterday / this
   * month / last month, and fee received today and this month. Aggregates
   * only — each figure opens the full report that lists the rows behind it.
   */
  async snapshot(schoolId: string, classId?: string) {
    const today = istDay(new Date());
    const yesterday = istDay(new Date(Date.now() - 864e5));
    const [y, m] = today.split('-').map(Number);
    const lmY = m === 1 ? y - 1 : y;
    const lm = m === 1 ? 12 : m - 1;
    const p2 = (n: number) => String(n).padStart(2, '0');
    const r = {
      today: parseRange(today, today),
      yesterday: parseRange(yesterday, yesterday),
      month: parseRange(`${today.slice(0, 7)}-01`, today),
      lastMonth: parseRange(`${lmY}-${p2(lm)}-01`, `${lmY}-${p2(lm)}-${p2(new Date(Date.UTC(lmY, lm, 0)).getUTCDate())}`),
    };
    const span = (x: Range) => ({ gte: x.gte, lte: x.lte });
    // A class narrows the student side; staff figures stay school-wide.
    const ofClass = classId ? { section: { classId } } : {};
    const inClass = classId ? { studentId: { in: await classStudentIds(schoolId, classId) } } : {};
    const admitted = (x: Range) => db.student.count({ where: { schoolId, deletedAt: null, ...ofClass, admissionDate: span(x) } });
    const received = (x: Range) =>
      db.feePayment.aggregate({ where: { schoolId, kind: 'PAID', ...inClass, paidDate: span(x) }, _sum: { amount: true } });

    const [
      active, staff, teachers, admToday, admYesterday, admMonth, admLastMonth,
      feeToday, feeMonth, concession, studentMarks, staffMarks,
    ] = await Promise.all([
      db.student.count({ where: { schoolId, deletedAt: null, isActive: true, ...ofClass } }),
      db.employee.count({ where: { schoolId, deletedAt: null } }),
      db.employee.count({ where: { schoolId, deletedAt: null, user: { role: 'TEACHER' } } }),
      admitted(r.today), admitted(r.yesterday), admitted(r.month), admitted(r.lastMonth),
      received(r.today), received(r.month),
      db.feePayment.aggregate({ where: { schoolId, kind: 'DISCOUNT', ...inClass, createdAt: span(r.month) }, _sum: { amount: true } }),
      db.studentAttendance.groupBy({ by: ['status'], where: { schoolId, date: span(r.today), student: { deletedAt: null, ...ofClass } }, _count: true }),
      db.employeeAttendance.groupBy({ by: ['status'], where: { schoolId, date: span(r.today), employee: { deletedAt: null } }, _count: true }),
    ]);

    const summarise = (rows: { status: string; _count: number }[]) => {
      const c = blankCounts();
      for (const row of rows) tally(c, row.status, row._count);
      return { ...c, attended: c.present + c.late, pct: attendedRate(c) };
    };

    return {
      today,
      month: { from: r.month.from, to: r.month.to },
      lastMonth: { from: r.lastMonth.from, to: r.lastMonth.to },
      yesterday,
      students: { active, newToday: admToday },
      staff: { total: staff, teachers },
      admissions: { today: admToday, yesterday: admYesterday, thisMonth: admMonth, lastMonth: admLastMonth },
      fees: { today: N(feeToday._sum.amount), thisMonth: N(feeMonth._sum.amount), concessionThisMonth: N(concession._sum.amount) },
      attendance: { students: summarise(studentMarks), staff: summarise(staffMarks) },
    };
  }

  // ── Staff attendance ────────────────────────────────────────────────────────
  /**
   * Staff attendance for the period — per person, per department and per day —
   * with the same counting rule as students.
   */
  async staffAttendance(schoolId: string, range: Range) {
    const staff = await db.employee.findMany({
      where: { schoolId, deletedAt: null },
      select: {
        id: true, employeeCode: true,
        user: { select: { firstName: true, lastName: true, phone: true, role: true } },
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
    });
    const ids = staff.map((s) => s.id);
    const where = { schoolId, employeeId: { in: ids }, date: { gte: range.gte, lte: range.lte } };
    const [perPerson, perDay] = await Promise.all([
      ids.length ? db.employeeAttendance.groupBy({ by: ['employeeId', 'status'], where, _count: true }) : Promise.resolve([] as any[]),
      ids.length ? db.employeeAttendance.groupBy({ by: ['date', 'status'], where, _count: true }) : Promise.resolve([] as any[]),
    ]);

    const byPerson = new Map<string, AttCounts>();
    for (const r of perPerson) {
      const c = byPerson.get(r.employeeId) || blankCounts();
      tally(c, r.status, r._count);
      byPerson.set(r.employeeId, c);
    }

    const totals = blankCounts();
    const departments = new Map<string, AttCounts & { name: string; staff: number }>();
    const rows = staff
      .map((s) => {
        const c = byPerson.get(s.id) || blankCounts();
        addCounts(totals, c);
        const name = s.department?.name || 'No department';
        const d = departments.get(name) || { name, staff: 0, ...blankCounts() };
        d.staff++;
        addCounts(d, c);
        departments.set(name, d);
        return {
          employeeId: s.id,
          code: s.employeeCode,
          name: fullName(s.user),
          phone: s.user?.phone ?? '',
          role: s.user?.role ?? '',
          designation: s.designation?.name ?? '',
          department: s.department?.name ?? '',
          ...c,
          pct: attendedRate(c),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const daily = new Map<string, AttCounts>();
    for (const r of perDay) {
      const day = istDay(r.date);
      const c = daily.get(day) || blankCounts();
      tally(c, r.status, r._count);
      daily.set(day, c);
    }

    return {
      range: { from: range.from, to: range.to },
      totals: {
        ...totals,
        pct: attendedRate(totals),
        staff: staff.length,
        recorded: rows.filter((r) => r.total > 0).length,
        markedDays: daily.size,
      },
      daily: [...daily.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, c]) => ({ date, attended: c.present + c.late, absent: c.absent, leave: c.leave, total: c.total, pct: attendedRate(c) })),
      departments: [...departments.values()]
        .map((d) => ({ ...d, pct: attendedRate(d) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      staff: rows,
    };
  }

  // ── Birthdays ───────────────────────────────────────────────────────────────
  /**
   * Current students and staff whose birthday falls in the next `days` days,
   * today included, soonest first. A 29 February birthday is shown on
   * 28 February in a year that has no 29th.
   */
  /** With a class: that class's students only (staff belong to no class). */
  async birthdays(schoolId: string, days = 30, classId?: string) {
    const span = Math.min(366, Math.max(1, Math.round(days) || 30));
    const today = istDay(new Date());
    const [ty, tm, td] = today.split('-').map(Number);
    const t0 = Date.UTC(ty, tm - 1, td);
    const p2 = (n: number) => String(n).padStart(2, '0');

    const [students, staff] = await Promise.all([
      db.student.findMany({
        where: { schoolId, deletedAt: null, isActive: true, ...(classId ? { section: { classId } } : {}) },
        select: {
          id: true, dateOfBirth: true, rollNumber: true, fatherName: true,
          user: { select: { firstName: true, lastName: true, phone: true } },
          section: { select: { name: true, class: { select: { name: true } } } },
        },
      }),
      db.employee.findMany({
        where: { schoolId, deletedAt: null, dateOfBirth: { not: null }, ...(classId ? { id: { in: [] } } : {}) },
        select: {
          id: true, dateOfBirth: true, employeeCode: true,
          user: { select: { firstName: true, lastName: true, phone: true } },
          designation: { select: { name: true } },
          department: { select: { name: true } },
        },
      }),
    ]);

    /** The next birthday on or after today, when it falls inside the window. */
    const upcoming = (dob: Date | null) => {
      if (!dob) return null;
      const [by, bm, bd] = istDay(dob).split('-').map(Number);
      for (const year of [ty, ty + 1]) {
        const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
        const t = Date.UTC(year, bm - 1, bm === 2 && bd === 29 && !leap ? 28 : bd);
        if (t < t0) continue;
        const inDays = Math.round((t - t0) / 864e5);
        if (inDays >= span) return null;
        return { date: new Date(t).toISOString().slice(0, 10), inDays, turning: year - by, dateOfBirth: `${by}-${p2(bm)}-${p2(bd)}` };
      }
      return null;
    };

    const people: any[] = [];
    for (const s of students) {
      const b = upcoming(s.dateOfBirth);
      if (b) people.push({
        id: s.id, kind: 'student', name: fullName(s.user), detail: classLabel(s.section),
        rollNumber: s.rollNumber, fatherName: s.fatherName ?? '', phone: s.user?.phone ?? '', ...b,
      });
    }
    for (const e of staff) {
      const b = upcoming(e.dateOfBirth);
      if (b) people.push({
        id: e.id, kind: 'staff', name: fullName(e.user), detail: e.designation?.name || e.department?.name || 'Staff',
        rollNumber: e.employeeCode, fatherName: '', phone: e.user?.phone ?? '', ...b,
      });
    }
    people.sort((a, b) => a.inDays - b.inDays || a.name.localeCompare(b.name));

    return {
      days: span,
      from: today,
      to: new Date(t0 + (span - 1) * 864e5).toISOString().slice(0, 10),
      totals: {
        students: people.filter((p) => p.kind === 'student').length,
        staff: people.filter((p) => p.kind === 'staff').length,
        today: people.filter((p) => p.inDays === 0).length,
        staffWithoutDob: await db.employee.count({ where: { schoolId, deletedAt: null, dateOfBirth: null } }),
      },
      people,
    };
  }

  // ── WhatsApp messages ───────────────────────────────────────────────────────
  /**
   * WhatsApp messages the school sent in the period, from the daily counters
   * the WhatsApp module keeps (sent / delivered / read / failed), plus each fee
   * reminder of a fee-bill run where that module is installed. The counters
   * are kept per UTC day, so the range selects those days.
   */
  async whatsapp(schoolId: string, range: Range) {
    const store = (db as any).whatsAppMessageStat;
    const reminders = (db as any).feeBillMessage;
    const [stats, messages] = await Promise.all([
      store
        ? store.findMany({
            where: { schoolId, date: { gte: new Date(`${range.from}T00:00:00.000Z`), lte: new Date(`${range.to}T00:00:00.000Z`) } },
            orderBy: { date: 'asc' },
          }).catch(() => [])
        : [],
      reminders
        ? reminders.findMany({
            where: {
              schoolId,
              OR: [
                { sentAt: { gte: range.gte, lte: range.lte } },
                { sentAt: null, createdAt: { gte: range.gte, lte: range.lte } },
              ],
            },
            select: { id: true, names: true, phone: true, amount: true, sentAmount: true, status: true, error: true, sentAt: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 5000,
          }).catch(() => [])
        : [],
    ]);

    const totals = { sent: 0, delivered: 0, read: 0, failed: 0 };
    const monthly = new Map(monthsIn(range).map((m) => [m, { month: m, sent: 0, delivered: 0, read: 0, failed: 0 }]));
    const daily = (stats as any[]).map((r) => {
      const row = { date: new Date(r.date).toISOString().slice(0, 10), sent: N(r.sent), delivered: N(r.delivered), read: N(r.read), failed: N(r.failed) };
      totals.sent += row.sent; totals.delivered += row.delivered; totals.read += row.read; totals.failed += row.failed;
      const mo = monthly.get(row.date.slice(0, 7));
      if (mo) { mo.sent += row.sent; mo.delivered += row.delivered; mo.read += row.read; mo.failed += row.failed; }
      return row;
    });

    const byStatus = new Map<string, number>();
    const reminderRows = (messages as any[]).map((r) => {
      add(byStatus, r.status, 1);
      return {
        id: r.id, names: r.names, phone: r.phone, amount: N(r.sentAmount ?? r.amount), status: r.status,
        error: r.error ?? '', date: r.sentAt ?? r.createdAt,
      };
    });

    return {
      range: { from: range.from, to: range.to },
      totals: { ...totals, deliveredPct: pct(totals.delivered, totals.sent), readPct: pct(totals.read, totals.sent), activeDays: daily.filter((d) => d.sent > 0).length },
      daily,
      monthly: [...monthly.values()],
      reminders: {
        total: reminderRows.length,
        byStatus: [...byStatus.entries()].map(([status, count]) => ({ status, count })),
        rows: reminderRows,
      },
    };
  }
}

export default new ReportsService();
