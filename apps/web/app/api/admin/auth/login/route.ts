import { NextResponse } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  ADMIN_USERNAME,
  clearLoginFailures,
  clientIp,
  isLoginLocked,
  isSameOrigin,
  recordLoginFailure,
  sessionCookieOptions,
  signSession,
  timingSafeStringEqual,
} from '@/lib/admin-auth';
import { createDb } from '@/lib/db/client';
import { hashIp, recordAudit } from '@/lib/db/audit';
import { consumeRateLimit } from '@/lib/public-api';

export const dynamic = 'force-dynamic';

interface LoginBody {
  username?: unknown;
  password?: unknown;
}

// POST /api/admin/auth/login — verify the admin password, apply the lockout,
// and set the signed session cookie. Never echoes or logs a credential.
export async function POST(request: Request): Promise<NextResponse> {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'invalid request origin' }, { status: 403 });
  }

  const password = process.env.ADMIN_PASSWORD;
  if (typeof password !== 'string' || password.length === 0) {
    return NextResponse.json({ error: 'admin area is not configured' }, { status: 503 });
  }

  let body: LoginBody | null = null;
  try {
    body = (await request.json()) as LoginBody | null;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const submittedUsername =
    typeof body?.username === 'string' ? body.username.trim() : ADMIN_USERNAME;
  const submittedPassword = typeof body?.password === 'string' ? body.password : '';
  const lockKey = await hashIp(clientIp(request));
  const db = createDb();

  // DB-backed limiter (shared across instances) in addition to the in-memory
  // failure lockout below. Falls back to the per-process limiter when the
  // consume_rate_limit SQL function is unavailable.
  if (!(await consumeRateLimit(db, `admin-login:ip:${lockKey}`, 30, 15 * 60))) {
    return NextResponse.json(
      { error: 'Too many failed attempts. Try again later.' },
      { status: 429 },
    );
  }

  if (isLoginLocked(lockKey)) {
    return NextResponse.json(
      { error: 'Too many failed attempts. Try again later.' },
      { status: 429 },
    );
  }

  const [usernameOk, passwordOk] = await Promise.all([
    timingSafeStringEqual(submittedUsername, ADMIN_USERNAME),
    timingSafeStringEqual(submittedPassword, password),
  ]);

  if (!usernameOk || !passwordOk) {
    recordLoginFailure(lockKey);
    await recordAudit(db, {
      action: 'admin.login_failed',
      actor: 'anonymous',
      ipHash: lockKey,
    });
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
  }

  clearLoginFailures(lockKey);
  const { token } = await signSession(ADMIN_USERNAME, password);
  const response = NextResponse.json({ success: true });
  response.cookies.set(ADMIN_COOKIE_NAME, token, sessionCookieOptions());
  await recordAudit(db, {
    action: 'admin.login',
    actor: ADMIN_USERNAME,
    ipHash: lockKey,
  });
  return response;
}
