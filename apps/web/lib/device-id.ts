/**
 * One helper module for device-id validation and display.
 *
 * The app used to send a package/version string that was identical for every
 * install (e.g. "com.khanblair.trophygames_1.0.0"). New installs send a random
 * per-install UUID. UUIDs are the only writable identity. Legacy ids are kept
 * for display and historical rows only; LEGACY_DEVICE_ACCESS (default false)
 * controls whether they still receive access in read/verify paths.
 */

/** Prefix used by every legacy (package/version based) device id. */
export const LEGACY_DEVICE_PREFIX = 'com.khanblair.trophygames';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a canonical UUID (any version), case-insensitive. */
export function isUuid(value: string): boolean {
    return UUID_PATTERN.test(value.trim());
}

/** True for the old non-unique package/version device ids. */
export function isLegacyDeviceId(value: string): boolean {
    return value.startsWith(LEGACY_DEVICE_PREFIX);
}

/**
 * Writes accept UUIDs only. The old package/version ids were shared by every
 * install, so treating one as an identity lets anyone act as anyone else.
 * Legacy ids are still recognised for display and historical rows, but they
 * can no longer create a token, purchase, request, user or device row.
 */
export function isValidDeviceId(value: string): boolean {
    return isUuid(value.trim());
}

/**
 * Short, copyable display code: "TG-1A2B-3C4D" for a UUID. Legacy rows get a
 * clear marker instead of a misleading code; the full id is always available
 * via the table's copy action.
 */
export function getDeviceDisplayCode(value: string): string {
    if (isLegacyDeviceId(value)) return 'TG-LEGACY';
    const hex = value.replace(/[^0-9a-f]/gi, '').toUpperCase();
    if (hex.length < 8) return 'TG-????????';
    const firstEight = hex.slice(0, 8);
    return `TG-${firstEight.slice(0, 4)}-${firstEight.slice(4)}`;
}

/**
 * Server-side access gate. Legacy ids are denied unless
 * LEGACY_DEVICE_ACCESS="true" is set explicitly (only for a temporary,
 * supervised migration window).
 */
export function legacyDeviceAccessAllowed(): boolean {
    return process.env.LEGACY_DEVICE_ACCESS === 'true';
}

/** Reason returned by access endpoints when legacy access is disabled. */
export const LEGACY_ACCESS_DENIED_REASON = 'Please update the app to continue.';
