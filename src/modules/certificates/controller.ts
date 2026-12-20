import { Request, Response } from 'express';
import { successResponse, errorResponse } from '@common/utils/response';
import certificatesService from './service';

/**
 * The school is always the caller's own, taken from the JWT — never from the
 * request — so one school can never read or issue another's certificates.
 */
const run =
  (fn: (schoolId: string, req: Request) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response) => {
    const schoolId = req.user?.schoolId;
    if (!schoolId) return void errorResponse(res, 400, 'No school context');
    try {
      successResponse(res, status, await fn(schoolId, req));
    } catch (error: any) {
      errorResponse(res, 400, error?.message || 'Certificate request failed');
    }
  };

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export default {
  students: run((s, req) => certificatesService.students(s, str(req.query.classId))),
  prefill: run((s, req) => certificatesService.prefill(s, req.query.type, String(req.query.studentId ?? ''))),
  list: run((s, req) => certificatesService.list(s, req.query.type)),
  get: run((s, req) => certificatesService.get(s, req.params.id)),
  issue: run((s, req) => certificatesService.issue(s, req.user?.id, req.body), 201),
  remove: run((s, req) => certificatesService.remove(s, req.params.id)),
};
