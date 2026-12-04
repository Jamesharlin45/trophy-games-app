import { NextResponse } from 'next/server';

/**
 * Admin authentication shared by `proxy.ts` and every privileged route
 * handler.
 *
 * Two credential types are accepted:
 *   1. A signed, httpOnly session cookie issued by /api/admin/auth/login
 *      (the normal browser flow).
 *   2. HTTP Basic auth with ADMIN_PASSWORD (kept as an operator fallback for
 *      curl / scripts that already use it).
 *
 * The signing key is ADMIN_SESSION_SECRET when configured, otherwise a value
 * derived from ADMIN_PASSWORD. Changing either invalidates existing sessions.
 * Nothing here logs or returns a credential.
 */

export const ADMIN_COOKIE_NAME = 'tg_admin_session';
export const ADMIN_USERNAME = 'admin';

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const textEncoder = new TextEncoder();

interface SessionPayload {
  sub: string;
  iat: number;
  exp: number;
}

const loginFailures = new Map<string, { count: number; resetAt: number }>();

function adminPassword(): string | null {
  const password = process.env.ADMIN_PASSWORD;
  return typeof password === 'string' && password.length > 0 ? password : null;
}

function sessionSecret(password: string): string {
  const dedicated = process.env.ADMIN_SESSION_SECRET;
  if (typeof dedicated === 'string' && dedicated.length > 0) return dedicated;
  return `trophy-games-admin-session:${password}`;
}

/** Constant-time comparison for two already-equal-length byte arrays. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(value)));
}

/** Constant-time string comparison (submitted vs expected). */
export async function timingSafeStringEqual(submitted: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(submitted), sha256(expected)]);
  return timingSafeEqualBytes(a, b);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array | null {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '').replace(/=+$/, '');
  if (normalized.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]*$/.test(normalized)) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(data)));
}

/** Issue a signed session token valid for 8 hours. */
export async function signSession(
  subject: string,
  password: string,
  nowMs: number = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  const issuedAt = Math.floor(nowMs / 1000);
  const payload: SessionPayload = {
    sub: subject,
    iat: issuedAt,
    exp: issuedAt + SESSION_TTL_SECONDS,
  };
  const encoded = base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const signature = base64UrlEncode(await hmac(sessionSecret(password), encoded));
  return { token: `${encoded}.${signature}`, expiresAt: payload.exp };
}

/** Verify signature and expiry of a session token. */
export async function verifySessionToken(
  token: string,
  password: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return false;

  const expected = await hmac(sessionSecret(password), encoded);
  const provided = base64UrlDecode(signature);
  if (!provided || !timingSafeEqualBytes(provided, expected)) return false;

  const payloadBytes = base64UrlDecode(encoded);
  if (!payloadBytes) return false;
  let payload: SessionPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes)) as SessionPayload;
  } catch {
    return false;
  }
  if (payload.sub !== ADMIN_USERNAME) return false;
  const nowSeconds = Math.floor(nowMs / 1000);
  return typeof payload.exp === 'number' && payload.exp > nowSeconds;
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const entry of header.split(';')) {
    const index = entry.indexOf('=');
    if (index === -1) continue;
    if (entry.slice(0, index).trim() !== name) continue;
    return decodeURIComponent(entry.slice(index + 1).trim());
  }
  return null;
}

/** Parse an `Authorization: Basic` header without exposing its value. */
function basicCredentials(header: string | null): string | null {
  const match = header ? /^Basic\s+(\S+)$/i.exec(header.trim()) : null;
  if (!match) return null;
  const normalized = match[1].replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(normalized)) return null;
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    return atob(padded);
  } catch {
    return null;
  }
}

export async function isBasicAuthValid(
  request: Request,
  password: string,
): Promise<boolean> {
  const credentials = basicCredentials(request.headers.get('authorization'));
  if (!credentials) return false;
  return timingSafeStringEqual(credentials, `${ADMIN_USERNAME}:${password}`);
}

function requestHost(request: Request): string | null {
  return (
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ??
    request.headers.get('host')
  );
}

function originHost(value: string): string | null {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/** Origin/Referer guard for mutating browser requests (CSRF defence). */
export function isSameOrigin(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  const host = requestHost(request);
  if (!host) return false;

  const configured = process.env.NEXT_PUBLIC_APP_URL;
  const configuredHost = configured ? originHost(configured) : null;

  const origin = request.headers.get('origin');
  if (origin) {
    const candidate = originHost(origin);
    return candidate === host || (configuredHost !== null && candidate === configuredHost);
  }

  const referer = request.headers.get('referer');
  if (referer) {
    const candidate = originHost(referer);
    return candidate === host || (configuredHost !== null && candidate === configuredHost);
  }

  // No Origin/Referer: allow server-to-server Basic auth callers. Browser
  // cookie-authenticated mutations always include Origin, so this does not
  // weaken CSRF protection.
  return true;
}

export function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown';
}

export function isLoginLocked(key: string, nowMs: number = Date.now()): boolean {
  const record = loginFailures.get(key);
  if (!record) return false;
  if (record.resetAt <= nowMs) {
    loginFailures.delete(key);
    return false;
  }
  return record.count >= LOGIN_MAX_FAILURES;
}

export function recordLoginFailure(key: string, nowMs: number = Date.now()): void {
  const current = loginFailures.get(key);
  if (!current || current.resetAt <= nowMs) {
    loginFailures.set(key, { count: 1, resetAt: nowMs + LOGIN_WINDOW_MS });
    return;
  }
  current.count += 1;
}

export function clearLoginFailures(key: string): void {
  loginFailures.delete(key);
}

/** True when the request carries a valid session cookie or valid Basic auth. */
export async function isAdminRequestAuthorized(request: Request): Promise<boolean> {
  const password = adminPassword();
  if (!password) return false;

  const token = readCookie(request, ADMIN_COOKIE_NAME);
  if (token && (await verifySessionToken(token, password))) return true;
  return isBasicAuthValid(request, password);
}

/**
 * Second-layer guard used inside privileged route handlers. Returns a
 * NextResponse to send when the request is rejected, or null when allowed.
 */
export async function requireAdmin(request?: Request): Promise<NextResponse | null> {
  const password = adminPassword();
  if (!password) {
    return NextResponse.json({ error: 'admin area is not configured' }, { status: 503 });
  }

  if (request && !isSameOrigin(request)) {
    return NextResponse.json({ error: 'invalid request origin' }, { status: 403 });
  }

  if (request) {
    const token = readCookie(request, ADMIN_COOKIE_NAME);
    if (token && (await verifySessionToken(token, password))) return null;
    if (await isBasicAuthValid(request, password)) return null;
  }

  return NextResponse.json(
    { error: 'unauthorized' },
    { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="admin"' } },
  );
}

export function sessionCookieOptions(): {
  httpOnly: true;
  secure: boolean;
  sameSite: 'strict';
  path: '/';
  maxAge: number;
} {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  };
}
