/**
 * App identity sent with every API request.
 *
 * The server uses `X-App-Version` / `X-App-Build` for diagnostics and store
 * compatibility checks. Values come from the installed native build first
 * (expo-application) and fall back to the Expo config so a development build
 * still sends a useful pair. Nothing here is secret and nothing is logged.
 */

import * as Application from 'expo-application';
import Constants from 'expo-constants';

export interface AppIdentity {
    version: string;
    build: string;
}

const UNKNOWN = 'unknown';

function clean(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

let cached: AppIdentity | null = null;

/** Read once per app session; native values cannot change while running. */
export function getAppIdentity(): AppIdentity {
    if (cached) return cached;

    let version: string | null = null;
    let build: string | null = null;

    try {
        version = clean(Application.nativeApplicationVersion);
        build = clean(Application.nativeBuildVersion);
    } catch {
        // Native module unavailable (web / dev sandbox) — use the config below.
    }

    let config: typeof Constants.expoConfig = null;
    try {
        config = Constants.expoConfig ?? null;
    } catch {
        config = null;
    }

    version ??= clean(config?.version);
    build ??=
        clean(config?.android?.versionCode) ??
        clean(config?.ios?.buildNumber) ??
        version;

    cached = {
        version: version ?? UNKNOWN,
        build: build ?? UNKNOWN,
    };
    return cached;
}

/** Test-only reset: the identity is cached for the process lifetime. */
export function resetAppIdentityForTests(): void {
    cached = null;
}
