import fs from 'fs';
import https from 'https';
import path from 'path';
import { Router, Request, Response } from 'express';
import { db } from '@common/database/client';
import { config } from '@config/environment';
import { successResponse } from '@common/utils/response';

const router = Router();

/**
 * Public school branding lookup — resolves a school's name + logo from the
 * request host / subdomain (or an explicit ?slug=). Used by the login page,
 * which runs before authentication, so this route must stay public (no auth).
 *
 *   GET /api/v1/public/school?host=dps.globalschoolmitra.com
 *   GET /api/v1/public/school?slug=dps
 *
 * Returns the school { name, logo, slug } or null when the host maps to no
 * tenant (e.g. localhost, the apex/www domain, or a bare API host).
 */
router.get('/school', async (req: Request, res: Response) => {
  try {
    const rawHost = String(req.query.host || req.get('host') || '');
    const host = rawHost.split(':')[0]; // strip any :port
    let slug = req.query.slug ? String(req.query.slug).trim() : '';

    // Derive the slug from a subdomain of the configured platform domain.
    if (!slug && host) {
      const platformDomain = config.domain.platform; // e.g. globalschoolmitra.com
      const parts = host.split('.');
      if (host.endsWith(`.${platformDomain}`) && parts.length > platformDomain.split('.').length) {
        const s = parts[0];
        if (s !== 'api' && s !== 'www') slug = s;
      }
    }

    let school: { name: string; logo: string | null; slug: string } | null = null;

    if (slug) {
      school = await db.school.findUnique({
        where: { slug },
        select: { name: true, logo: true, slug: true },
      });
    }

    // Fall back to a custom-domain lookup (schools served on their own domain).
    if (!school && host) {
      const domain = await db.schoolDomain.findUnique({
        where: { domain: host },
        include: { school: { select: { name: true, logo: true, slug: true } } },
      });
      if (domain?.isActive) school = domain.school;
    }

    return void successResponse(res, 200, school, school ? 'School found' : 'No school for host');
  } catch {
    // Never block the login page on branding — just return no school.
    return void successResponse(res, 200, null, 'No school');
  }
});

/**
 * Public platform statistics for the marketing landing page — aggregate,
 * non-sensitive counts across all tenants. No auth (shown before login).
 *
 *   GET /api/v1/public/stats
 *   → { schools, students, employees, parents }
 *
 * `schools` excludes the internal "platform" tenant and any soft-deleted rows.
 */
router.get('/stats', async (_req: Request, res: Response) => {
  try {
    const [schools, students, employees, parents] = await Promise.all([
      db.school.count({ where: { deletedAt: null, slug: { not: 'platform' } } }),
      db.student.count({ where: { deletedAt: null } }),
      db.employee.count({ where: { deletedAt: null } }),
      db.parent.count({ where: { deletedAt: null } }),
    ]);
    return void successResponse(res, 200, { schools, students, employees, parents }, 'Platform stats');
  } catch {
    // Never block the landing page — return zeros so the UI can fall back.
    return void successResponse(res, 200, { schools: 0, students: 0, employees: 0, parents: 0 }, 'Stats unavailable');
  }
});

/**
 * Public list of onboarded schools for the marketing site's "trusted by"
 * marquee. Names and logos only — no contact details, no counts per school.
 * No auth (shown before login).
 *
 *   GET /api/v1/public/schools
 *   → { schools: [{ name, logo, city }], total }
 *
 * `total` is the full count so the heading can say "trusted by N schools" even
 * though the list itself is capped. Filters match /public/stats exactly, so the
 * marquee and the stats strip can never disagree.
 */
router.get('/schools', async (_req: Request, res: Response) => {
  const where = { deletedAt: null, slug: { not: 'platform' } } as const;
  try {
    const [schools, total] = await Promise.all([
      db.school.findMany({
        where,
        select: { name: true, logo: true, city: true },
        orderBy: { createdAt: 'desc' },
        take: 60, // enough to fill the marquee; keeps the payload small
      }),
      db.school.count({ where }),
    ]);
    return void successResponse(res, 200, { schools, total }, 'Public schools');
  } catch {
    // Never block the landing page — an empty list just hides the marquee.
    return void successResponse(res, 200, { schools: [], total: 0 }, 'Schools unavailable');
  }
});

/**
 * Phone app release info — the app asks on start whether a newer APK exists.
 * A release is two files in APP_RELEASE_DIR (default storage/app-release):
 *
 *   latest.json  { "versionCode": 3, "versionName": "1.0.2", "minVersionCode": 2,
 *                  "apkFile": "SchoolMitra-1.0.2-live.apk", "notes": "…" }
 *   the APK named by apkFile (or an absolute "apkUrl" to host it elsewhere)
 *
 * Publishing a release = copying both files there; no restart. Missing or
 * broken release info answers null, so the app simply shows no prompt.
 *
 *   GET /api/v1/public/app-version   → { versionCode, versionName, minVersionCode, notes, apkUrl } | null
 *   GET /api/v1/public/app-download  → the APK
 */
const RELEASE_DIR = path.resolve(process.env.APP_RELEASE_DIR || path.join(process.cwd(), 'storage', 'app-release'));

type AppRelease = { versionCode: number; versionName: string; minVersionCode: number; notes: string; apkFile: string | null; apkUrl: string | null };

function readRelease(): AppRelease | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(RELEASE_DIR, 'latest.json'), 'utf8'));
    const versionCode = Number(raw.versionCode);
    if (!Number.isInteger(versionCode) || versionCode < 1) return null;
    // Only a bare file name inside RELEASE_DIR, never a path out of it.
    const apkFile = typeof raw.apkFile === 'string' && /^[\w.-]+\.apk$/.test(raw.apkFile) ? raw.apkFile : null;
    const apkUrl = typeof raw.apkUrl === 'string' && /^https?:\/\//.test(raw.apkUrl) ? raw.apkUrl : null;
    if (!apkFile && !apkUrl) return null;
    const min = Number(raw.minVersionCode);
    return {
      versionCode,
      versionName: String(raw.versionName || versionCode),
      minVersionCode: Number.isInteger(min) && min > 0 ? Math.min(min, versionCode) : 0,
      notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : '',
      apkFile,
      apkUrl,
    };
  } catch {
    return null;
  }
}

router.get('/app-version', (req: Request, res: Response) => {
  const rel = readRelease();
  if (!rel) return void successResponse(res, 200, null, 'No app release');
  const hosted = rel.apkFile && fs.existsSync(path.join(RELEASE_DIR, rel.apkFile));
  const apkUrl = rel.apkUrl || (hosted ? `${req.protocol}://${req.get('host')}${req.baseUrl}/app-download` : null);
  if (!apkUrl) return void successResponse(res, 200, null, 'No app release');
  res.set('Cache-Control', 'no-cache');
  const { versionCode, versionName, minVersionCode, notes } = rel;
  return void successResponse(res, 200, { versionCode, versionName, minVersionCode, notes, apkUrl }, 'App release');
});

router.get('/app-download', (_req: Request, res: Response) => {
  const rel = readRelease();
  const file = rel?.apkFile ? path.join(RELEASE_DIR, rel.apkFile) : null;
  if (!rel || !file || !fs.existsSync(file)) return void res.status(404).json({ success: false, message: 'No app download' });
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.download(file, `SchoolMitra-${rel.versionName}.apk`);
});

/**
 * Image pass-through for uploads on R2. R2's public URL sends no CORS headers,
 * so a browser canvas (the WhatsApp receipt PDF) cannot read a school's logo or
 * stamp from it. This serves the same bytes from the API, where the CORS
 * middleware applies. Only URLs on our own bucket (R2_PUBLIC_URL) are fetched,
 * never an arbitrary host.
 *
 *   GET /api/v1/public/image?u=https://pub-….r2.dev/schools/…png
 */
const R2_ORIGIN = (() => {
  try { return process.env.R2_PUBLIC_URL ? new URL(process.env.R2_PUBLIC_URL).origin : ''; } catch { return ''; }
})();
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

router.get('/image', (req: Request, res: Response) => {
  let url: URL;
  try { url = new URL(String(req.query.u || '')); } catch { return void res.status(400).json({ success: false, message: 'Bad image address' }); }
  if (!R2_ORIGIN || url.protocol !== 'https:' || url.origin !== R2_ORIGIN) {
    return void res.status(400).json({ success: false, message: 'Not an uploaded image' });
  }
  const upstream = https.get(url, (up) => {
    const type = String(up.headers['content-type'] || '');
    const length = Number(up.headers['content-length'] || 0);
    if (up.statusCode !== 200 || !type.startsWith('image/') || length > MAX_IMAGE_BYTES) {
      up.resume();
      return void res.status(404).json({ success: false, message: 'Image not found' });
    }
    res.set({
      'Content-Type': type,
      'Cache-Control': 'public, max-age=86400',
      // helmet defaults to same-origin; the web app lives on another origin.
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    if (length) res.set('Content-Length', String(length));
    up.pipe(res);
  });
  upstream.setTimeout(15_000, () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => { if (!res.headersSent) res.status(502).json({ success: false, message: 'Image unavailable' }); });
});

export default router;
