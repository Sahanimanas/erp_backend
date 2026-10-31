import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import morgan from 'morgan';
import { config } from '@config/environment';
import { tenantMiddleware, requireSchool, schoolIsolation } from '@common/middleware/tenant';
import { authenticate, requireAuth } from '@common/middleware/auth';

// ─────────────────────────────────────────────────────────────────────────
// GLOBAL BigInt JSON SERIALIZATION
// Prisma returns BigInt for money/size columns (salaries, fee amounts, storage).
// JSON.stringify throws on BigInt by default, which crashes any endpoint that
// returns such a model. Serialize BigInt as a JS number (safe for all values
// in this domain, which are well below Number.MAX_SAFE_INTEGER).
// ─────────────────────────────────────────────────────────────────────────
(BigInt.prototype as any).toJSON = function () {
  return Number(this);
};

const app = express();

// Behind Render/Cloudflare, the client connects to the proxy, not to us — so
// the raw socket IP is the proxy's IP (same for every user). Trust ONE proxy
// hop so req.ip is read from X-Forwarded-For (the real client IP). Without
// this, express-rate-limit buckets all users together and 429s everyone.
// NOTE: use a number, not `true` — `true` makes X-Forwarded-For spoofable and
// express-rate-limit rejects it (ERR_ERL_PERMISSIVE_TRUST_PROXY).
app.set('trust proxy', 1);

// ─────────────────────────────────────────────────────────────────────────
// SECURITY MIDDLEWARE
// ─────────────────────────────────────────────────────────────────────────

app.use(helmet());

// FRONTEND_URL may be a comma-separated list of allowed origins.
const allowedOrigins = [
  ...(config.frontendUrl || '').split(',').map((s) => s.trim()),
  'http://localhost:5173',
  'http://localhost:5174',
  // Expo web (mobile app running in Chrome) dev servers
  'http://localhost:8081',
  'http://localhost:8082',
  'http://localhost:8083',
  'http://10.18.26.128:8083',
].filter(Boolean);

// The platform root domain — every tenant subdomain (www, dps, …) is allowed.
const ROOT_DOMAIN = config.domain.platform; // e.g. globalschoolmitra.com

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, Render health checks)
      if (!origin) return callback(null, true);
      let host = '';
      try { host = new URL(origin).hostname; } catch { /* ignore */ }
      const allowed =
        allowedOrigins.some((o) => origin === o) ||
        origin.endsWith('.vercel.app') ||
        host === ROOT_DOMAIN ||
        host.endsWith(`.${ROOT_DOMAIN}`); // www. / dps. / any tenant subdomain
      if (allowed) return callback(null, true);
      callback(new Error(`CORS: origin ${origin} not allowed`));
    },
    credentials: true,
    optionsSuccessStatus: 200,
  })
);

// Rate limiting
const limiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  // The WhatsApp connection page polls /whatsapp/status every few seconds
  // while linking (QR refreshes), which burns the per-IP quota and then 429s
  // the whole app. WhatsApp routes are authenticated and cheap — don't count
  // them against the limit.
  skip: (req) => req.path.includes('/whatsapp/'),
});

app.use(limiter);

// ─────────────────────────────────────────────────────────────────────────
// LOGGING MIDDLEWARE
// ─────────────────────────────────────────────────────────────────────────

if (config.isDevelopment) {
  app.use(morgan('dev'));
} else {
  app.use(morgan('combined'));
}

// ─────────────────────────────────────────────────────────────────────────
// BODY PARSING MIDDLEWARE
// ─────────────────────────────────────────────────────────────────────────

// Generous body limit so large photo uploads (sent as base64 JSON, ~1.33× the
// file size) are accepted without a per-MB cap on the client.
app.use(express.json({ limit: '60mb' }));
app.use(express.urlencoded({ extended: true, limit: '60mb' }));

// ─────────────────────────────────────────────────────────────────────────
// PUBLIC ROUTES (No auth required, before middleware)
// ─────────────────────────────────────────────────────────────────────────

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString(),
  });
});

// API version info
app.get(`/api/${config.domain.apiVersion}`, (req: Request, res: Response) => {
  res.status(200).json({
    success: true,
    message: 'School ERP API',
    version: config.domain.apiVersion,
    timestamp: new Date().toISOString(),
  });
});

// Module routes will be imported here
import authRoutes from '@modules/auth/routes';
import dashboardRoutes from '@modules/dashboard/routes';
import schoolRoutes from '@modules/school/routes';
import adminRoutes from '@modules/admin/routes';
import academicRoutes from '@modules/academic/routes';
import studentRoutes from '@modules/student/routes';
import sectionRoutes from '@modules/section/routes';
import parentRoutes from '@modules/parent/routes';
import employeeRoutes from '@modules/employee/routes';
import payrollRoutes from '@modules/payroll/routes';
import attendanceRoutes from '@modules/attendance/routes';
import feesRoutes from '@modules/fees/routes';
import accountingRoutes from '@modules/accounting/routes';
import examsRoutes from '@modules/exams/routes';
import timetableRoutes from '@modules/timetable/routes';
import classMgmtRoutes from '@modules/classmgmt/routes';
import resultMgmtRoutes from '@modules/resultmgmt/routes';
import notificationRoutes from '@modules/notifications/routes';
import noticeRoutes from '@modules/notice/routes';
import admissionRoutes from '@modules/admission/routes';
import feeMgmtRoutes from '@modules/feemgmt/routes';
import transportRoutes from '@modules/transport/routes';
import paymentsRoutes from '@modules/payments/routes';
import uploadRoutes from '@modules/upload/routes';
import contentRoutes from '@modules/content/routes';
import publicRoutes from '@modules/public/routes';
import whatsappRoutes from '@modules/whatsapp/routes';
import biometricRoutes from '@modules/biometric/routes';
import platformBillingRoutes from '@modules/platformbilling/routes';
import supportRoutes from '@modules/support/routes';
import platformUsageRoutes from '@modules/platformusage/routes';
import reportsRoutes from '@modules/reports/routes';
import certificateRoutes from '@modules/certificates/routes';
import deviceIngestRoutes from '@modules/biometric/ingest.routes';

// Auth routes (public, no school context needed)
app.use(`/api/${config.domain.apiVersion}/auth`, authRoutes);
// Public branding lookup (login page reads this before auth)
app.use(`/api/${config.domain.apiVersion}/public`, publicRoutes);
// Public biometric device ingest — devices authenticate with their own API key
// (no user JWT), so this must sit before the tenant/auth middleware below.
app.use(`/api/${config.domain.apiVersion}/device`, deviceIngestRoutes);

// ─────────────────────────────────────────────────────────────────────────
// MULTI-TENANT & AUTHENTICATION MIDDLEWARE (for protected routes)
// ─────────────────────────────────────────────────────────────────────────

app.use(tenantMiddleware);
app.use(schoolIsolation);
app.use(`/api/${config.domain.apiVersion}`, authenticate);

// Protected routes (require school context & auth)
app.use(`/api/${config.domain.apiVersion}/dashboard`, dashboardRoutes);
app.use(`/api/${config.domain.apiVersion}/schools`, schoolRoutes);
app.use(`/api/${config.domain.apiVersion}/admin`, adminRoutes);
app.use(`/api/${config.domain.apiVersion}/academic`, academicRoutes);
app.use(`/api/${config.domain.apiVersion}/admission`, admissionRoutes);
app.use(`/api/${config.domain.apiVersion}/fee-management`, feeMgmtRoutes);
app.use(`/api/${config.domain.apiVersion}/transport`, transportRoutes);
app.use(`/api/${config.domain.apiVersion}/payments`, paymentsRoutes);
app.use(`/api/${config.domain.apiVersion}/students`, studentRoutes);
app.use(`/api/${config.domain.apiVersion}/sections`, sectionRoutes);
app.use(`/api/${config.domain.apiVersion}/parents`, parentRoutes);
app.use(`/api/${config.domain.apiVersion}/employees`, employeeRoutes);
app.use(`/api/${config.domain.apiVersion}/payroll`, payrollRoutes);
app.use(`/api/${config.domain.apiVersion}/attendance`, attendanceRoutes);
app.use(`/api/${config.domain.apiVersion}/fees`, feesRoutes);
app.use(`/api/${config.domain.apiVersion}/accounting`, accountingRoutes);
app.use(`/api/${config.domain.apiVersion}/exams`, examsRoutes);
app.use(`/api/${config.domain.apiVersion}/timetable`, timetableRoutes);
app.use(`/api/${config.domain.apiVersion}/class-management`, classMgmtRoutes);
app.use(`/api/${config.domain.apiVersion}/result-management`, resultMgmtRoutes);
app.use(`/api/${config.domain.apiVersion}/notifications`, notificationRoutes);
app.use(`/api/${config.domain.apiVersion}/notices`, noticeRoutes);
app.use(`/api/${config.domain.apiVersion}/whatsapp`, whatsappRoutes);
app.use(`/api/${config.domain.apiVersion}/biometric`, biometricRoutes);
app.use(`/api/${config.domain.apiVersion}/uploads`, uploadRoutes);
app.use(`/api/${config.domain.apiVersion}/content`, contentRoutes);
app.use(`/api/${config.domain.apiVersion}/platform-billing`, platformBillingRoutes);
app.use(`/api/${config.domain.apiVersion}/support`, supportRoutes);
app.use(`/api/${config.domain.apiVersion}/platform-usage`, platformUsageRoutes);
app.use(`/api/${config.domain.apiVersion}/reports`, reportsRoutes);
app.use(`/api/${config.domain.apiVersion}/certificates`, certificateRoutes);

// ─────────────────────────────────────────────────────────────────────────
// ERROR HANDLING
// ─────────────────────────────────────────────────────────────────────────

// 404 handler
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: 'Route not found',
    path: req.path,
  });
});

// Global error handler
app.use(
  (err: any, req: Request, res: Response, next: NextFunction) => {
    console.error('Global error handler:', err);

    const statusCode = err.statusCode || err.status || 500;
    const message = err.message || 'Internal server error';

    res.status(statusCode).json({
      success: false,
      error: message,
      ...(config.isDevelopment && { stack: err.stack }),
    });
  }
);

export default app;
