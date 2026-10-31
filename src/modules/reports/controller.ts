import { Request, Response } from 'express';
import { successResponse, errorResponse } from '@common/utils/response';
import reportsService, { parseRange } from './service';

/**
 * The school is always the caller's own, taken from the JWT — never from the
 * query string — so one school can never read another's reports.
 */
const schoolOf = (req: Request) => req.user?.schoolId;

/** Wrap a report: resolve the school, run it, and turn bad input into a 400. */
const run =
  (fn: (schoolId: string, req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response) => {
    const schoolId = schoolOf(req);
    if (!schoolId) return void errorResponse(res, 400, 'No school context');
    try {
      successResponse(res, 200, await fn(schoolId, req));
    } catch (error: any) {
      errorResponse(res, 400, error?.message || 'Failed to build the report');
    }
  };

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export default {
  overview: run((s, req) => reportsService.overview(s, parseRange(req.query.from, req.query.to), str(req.query.classId))),
  income: run((s, req) => reportsService.income(s, parseRange(req.query.from, req.query.to), str(req.query.classId))),
  expense: run((s, req) => reportsService.expense(s, parseRange(req.query.from, req.query.to))),
  financial: run((s, req) => reportsService.financial(s, parseRange(req.query.from, req.query.to), str(req.query.classId))),
  feesDue: run((s, req) => reportsService.feesDue(s, str(req.query.month), str(req.query.classId))),
  attendance: run((s, req) =>
    reportsService.attendance(s, parseRange(req.query.from, req.query.to), {
      classId: str(req.query.classId),
      threshold: req.query.threshold ? Number(req.query.threshold) : undefined,
    })
  ),
  examList: run((s) => reportsService.examList(s)),
  exam: run((s, req) => {
    const examId = str(req.query.examId);
    if (!examId) throw new Error('Choose an exam');
    return reportsService.exam(s, examId, str(req.query.classId));
  }),
  students: run((s, req) => reportsService.students(s, parseRange(req.query.from, req.query.to), str(req.query.classId))),
  examSummary: run((s, req) => reportsService.examSummary(s, str(req.query.sessionId), str(req.query.classId))),
  snapshot: run((s, req) => reportsService.snapshot(s, str(req.query.classId))),
  staffAttendance: run((s, req) => reportsService.staffAttendance(s, parseRange(req.query.from, req.query.to))),
  birthdays: run((s, req) => reportsService.birthdays(s, req.query.days ? Number(req.query.days) : undefined, str(req.query.classId))),
  whatsapp: run((s, req) => reportsService.whatsapp(s, parseRange(req.query.from, req.query.to))),
};
