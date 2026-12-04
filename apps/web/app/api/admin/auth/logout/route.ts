import { NextResponse } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  ADMIN_USERNAME,
  clientIp,
  isSameOrigin,
  sessionCookieOptions,
} from '@/lib/admin-auth';
import { createDb } from '@/lib/db/client';
import { hashIp, recordAudit } from '@/lib/db/audit';

export const dynamic = 'force-dynamic';

// POST /api/admin/auth/logout — clear the session cookie.
export async function POST(request: Request): Promise<NextResponse> {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'invalid request origin' }, { status: 403 });
  }

  const response = NextResponse.json({ success: true });
  response.cookies.set(ADMIN_COOKIE_NAME, '', {
    ...sessionCookieOptions(),
    maxAge: 0,
  });
  await recordAudit(createDb(), {
    action: 'admin.logout',
    actor: ADMIN_USERNAME,
    ipHash: await hashIp(clientIp(request)),
  });
  return response;
}
