import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { ADMIN_COOKIE_NAME, isAdminRequestAuthorized } from '@/lib/admin-auth';

/**
 * Deny-by-default gate for every non-public route.
 *
 * Public by design:
 *   /api/app/*      the mobile app API (no admin credential)
 *   /api/cron/*     cron jobs (authenticated by CRON_SECRET in the handler)
 *   /admin/login    the login page itself
 *   /api/admin/auth/login  the login endpoint itself
 *   static files (_next/*, images, favicon, …)
 *
 * Everything else — including /api/stats, /api/match-stats and any route added
 * later — requires a valid admin session cookie or Basic auth. Route handlers
 * also call requireAdmin() as a second layer.
 */
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};

const PUBLIC_PREFIXES = [
  '/api/app',
  '/api/cron',
  '/admin/login',
  '/api/admin/auth/login',
];

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function isStaticAsset(pathname: string): boolean {
  if (pathname.startsWith('/_next/')) return true;
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  return lastSegment.includes('.');
}

export default async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  if (isPublicPath(pathname) || isStaticAsset(pathname)) {
    return NextResponse.next();
  }

  if (await isAdminRequestAuthorized(request)) {
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/')) {
    return NextResponse.json(
      { error: 'unauthorized' },
      { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="admin"' } },
    );
  }

  const loginUrl = new URL('/admin/login', request.url);
  loginUrl.searchParams.set('next', `${pathname}${request.nextUrl.search}`);
  return NextResponse.redirect(loginUrl);
}

/** Exported for tests. */
export function shouldRequireAdmin(pathname: string): boolean {
  return !isPublicPath(pathname) && !isStaticAsset(pathname);
}

/** Exported for tests. */
export const ADMIN_SESSION_COOKIE = ADMIN_COOKIE_NAME;
