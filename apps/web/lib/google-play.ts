/**
 * Google Play subscription verification (server-to-server, no SDK).
 *
 * Uses a service account to mint an RS256 JWT, exchanges it for an OAuth
 * access token, then calls purchases.subscriptionsv2.get. The purchase is
 * accepted only when Play reports a live subscription whose product id matches
 * the product the client claimed.
 *
 * Required env (see docs/SECURITY.md):
 *   GOOGLE_PLAY_PACKAGE_NAME          e.g. com.khanblair.trophygames
 *   GOOGLE_PLAY_SERVICE_ACCOUNT_JSON  the service-account JSON (one line)
 *
 * ALLOW_UNVERIFIED_PURCHASES=true is an explicit, development-only escape
 * hatch. Production must leave it unset.
 */

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
}

interface SubscriptionLineItem {
  productId?: string;
  expiryTime?: string;
}

interface SubscriptionPurchaseV2 {
  subscriptionState?: string;
  lineItems?: SubscriptionLineItem[];
  acknowledgementState?: string;
}

export interface PlayVerifiedPurchase {
  productId: string;
  expiresAt: string | null;
  subscriptionState: string;
}

export type PlayVerificationResult =
  | { verified: true; purchase: PlayVerifiedPurchase }
  | { verified: false; reason: string; retryable: boolean };

interface CachedToken {
  token: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;

export function isUnverifiedPurchasesAllowed(): boolean {
  return process.env.ALLOW_UNVERIFIED_PURCHASES === 'true';
}

function packageName(): string | null {
  const value = process.env.GOOGLE_PLAY_PACKAGE_NAME;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readServiceAccount(): ServiceAccount | null {
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ServiceAccount>;
    if (
      typeof parsed.client_email !== 'string' ||
      typeof parsed.private_key !== 'string'
    ) {
      return null;
    }
    return {
      client_email: parsed.client_email,
      private_key: parsed.private_key,
      token_uri: parsed.token_uri,
    };
  } catch {
    return null;
  }
}

function base64UrlEncode(value: string | Uint8Array): string {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function signJwt(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64UrlEncode(
    JSON.stringify({
      iss: account.client_email,
      scope: ANDROID_PUBLISHER_SCOPE,
      aud: account.token_uri ?? TOKEN_URI,
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(account.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)),
  );
  return `${unsigned}.${base64UrlEncode(signature)}`;
}

async function accessToken(account: ServiceAccount): Promise<string | null> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 60_000) return cachedToken.token;

  const assertion = await signJwt(account);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const response = await fetch(account.token_uri ?? TOKEN_URI, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as TokenResponse;
  if (!data.access_token) return null;
  cachedToken = {
    token: data.access_token,
    expiresAt: now + Math.max(60, data.expires_in ?? 3600) * 1000,
  };
  return cachedToken.token;
}

function liveState(state: string | undefined): boolean {
  return (
    state === 'SUBSCRIPTION_STATE_ACTIVE' ||
    state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' ||
    state === 'SUBSCRIPTION_STATE_CANCELED'
  );
}

function matchLineItem(
  items: SubscriptionLineItem[],
  productId: string,
): SubscriptionLineItem | null {
  return items.find((item) => item.productId === productId) ?? null;
}

/**
 * Verify a subscription purchase token against Google Play. Fails closed:
 * anything other than a positive, matching, unexpired subscription is a
 * rejection.
 */
export async function verifyGooglePlayPurchase(input: {
  productId: string;
  purchaseToken: string;
}): Promise<PlayVerificationResult> {
  if (isUnverifiedPurchasesAllowed()) {
    return {
      verified: true,
      purchase: { productId: input.productId, expiresAt: null, subscriptionState: 'UNVERIFIED_DEV' },
    };
  }

  const pkg = packageName();
  const account = readServiceAccount();
  if (!pkg || !account) {
    return {
      verified: false,
      reason: 'Google Play verification is not configured',
      retryable: false,
    };
  }

  let token: string | null;
  try {
    token = await accessToken(account);
  } catch {
    return { verified: false, reason: 'Could not obtain Google Play access token', retryable: true };
  }
  if (!token) {
    return { verified: false, reason: 'Could not obtain Google Play access token', retryable: true };
  }

  const url = `${API_BASE}/${encodeURIComponent(pkg)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(input.purchaseToken)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { verified: false, reason: 'Google Play verification request failed', retryable: true };
  }

  if (response.status === 400 || response.status === 404 || response.status === 410) {
    return { verified: false, reason: 'Purchase token was not found or is invalid', retryable: false };
  }
  if (!response.ok) {
    return {
      verified: false,
      reason: `Google Play verification returned ${response.status}`,
      retryable: response.status >= 500 || response.status === 429,
    };
  }

  let purchase: SubscriptionPurchaseV2;
  try {
    purchase = (await response.json()) as SubscriptionPurchaseV2;
  } catch {
    return { verified: false, reason: 'Google Play returned an invalid response', retryable: true };
  }

  const state = purchase.subscriptionState;
  if (!liveState(state)) {
    return {
      verified: false,
      reason: `Subscription is not active (${state ?? 'unknown'})`,
      retryable: false,
    };
  }

  const lineItem = matchLineItem(purchase.lineItems ?? [], input.productId);
  if (!lineItem) {
    return {
      verified: false,
      reason: 'Purchase token does not belong to the requested product',
      retryable: false,
    };
  }

  const expiresAt = lineItem.expiryTime ?? null;
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) {
    return { verified: false, reason: 'Subscription has expired', retryable: false };
  }

  return {
    verified: true,
    purchase: {
      productId: input.productId,
      expiresAt,
      subscriptionState: state ?? 'UNKNOWN',
    },
  };
}
