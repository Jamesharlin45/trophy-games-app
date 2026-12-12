import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { isLegacyDeviceId, isUuid, isValidDeviceId } from '@/lib/device-id';

export interface DbUser {
    _id: string;
    username: string;
    deviceId: string;
    createdAt: string;
    lastActiveAt?: string;
    isBlocked?: boolean;
    failedAttempts?: number;
    lastFailedAt?: string;
}

interface UserRow {
    id: string;
    username: string;
    device_id: string;
    created_at: string;
    last_active_at: string | null;
    is_blocked: boolean | null;
    failed_attempts: number | null;
    last_failed_at: string | null;
}

function mapUser(row: UserRow): DbUser {
    return {
        _id: row.id,
        username: row.username,
        deviceId: row.device_id,
        createdAt: row.created_at,
        lastActiveAt: row.last_active_at ?? undefined,
        isBlocked: row.is_blocked ?? undefined,
        failedAttempts: row.failed_attempts ?? undefined,
        lastFailedAt: row.last_failed_at ?? undefined,
    };
}

/** api.users.getAllUsers. */
export async function getAllUsers(db: SupabaseClient): Promise<DbUser[]> {
    const { data } = await db.from('users').select('*').order('created_at', { ascending: false }).limit(500);
    return ((data ?? []) as UserRow[]).map(mapUser);
}

/** api.users.blockUser. */
export async function blockUser(db: SupabaseClient, username: string): Promise<void> {
    await db.from('users').update({ is_blocked: true }).eq('username', username);
}

/** api.users.unblockUser. */
export async function unblockUser(db: SupabaseClient, username: string): Promise<void> {
    await db.from('users').update({ is_blocked: false, failed_attempts: 0 }).eq('username', username);
}

/** api.users.clearFailedAttempts. */
export async function clearFailedAttempts(db: SupabaseClient, username: string): Promise<void> {
    await db.from('users').update({ failed_attempts: 0, is_blocked: false }).eq('username', username);
}

/** api.users.checkUsername — true when the username is not taken by another
 * device. A username already owned by this device is available: logging out
 * and back in must never look like a collision. */
export async function checkUsername(
    db: SupabaseClient,
    username: string,
    deviceId?: string,
): Promise<{ available: boolean; ownedByDevice?: boolean }> {
    const { data } = await db
        .from('users')
        .select('id, device_id')
        .eq('username', username)
        .limit(1);
    const row = (data ?? [])[0] as Pick<UserRow, 'id' | 'device_id'> | undefined;
    if (!row) return { available: true };
    if (deviceId && row.device_id === deviceId) {
        return { available: true, ownedByDevice: true };
    }
    // Same migration rule as registerUser: a UUID install may claim the
    // username still bound to the old shared legacy device id.
    if (deviceId && isUuid(deviceId) && isLegacyDeviceId(row.device_id)) {
        return { available: true };
    }
    return { available: false };
}

/** api.users.registerUser — Convex port, same rules: the username-taken
 * check runs first, then an already-registered device is rebound to the new
 * username (with lastActiveAt), otherwise a new user row is inserted
 * (isBlocked: false).
 *
 * Login after logout: the username is bound to a device, so a device may
 * always sign back in with its own username. It may never claim a username
 * owned by a different device, and it may not silently rename itself. */
export async function registerUser(
    db: SupabaseClient,
    username: string,
    deviceId: string,
): Promise<{ success: boolean; reason?: string }> {
    if (!isValidDeviceId(deviceId)) {
        return { success: false, reason: 'Invalid device id' };
    }

    const { data: byUsernameRows, error: usernameError } = await db
        .from('users')
        .select('id, device_id')
        .eq('username', username)
        .limit(1);
    if (usernameError) throw new Error(usernameError.message);
    const byUsername = (byUsernameRows ?? [])[0] as Pick<UserRow, 'id' | 'device_id'> | undefined;
    if (byUsername) {
        // Same device signing back in: restore the session, never "taken".
        if (byUsername.device_id === deviceId) {
            const { error } = await db
                .from('users')
                .update({ last_active_at: nowIso() })
                .eq('id', byUsername.id);
            if (error) throw new Error(error.message);
            return { success: true };
        }
        // After an app update the same person has a new per-install UUID.
        // Re-bind their old row instead of losing the username to a "taken"
        // error. Only legacy -> UUID migration is allowed here.
        if (isUuid(deviceId) && isLegacyDeviceId(byUsername.device_id)) {
            const { error } = await db
                .from('users')
                .update({ device_id: deviceId, last_active_at: nowIso() })
                .eq('id', byUsername.id);
            if (error) throw new Error(error.message);
            return { success: true };
        }
        return { success: false, reason: 'Username already taken by another device' };
    }

    const { data: byDeviceRows, error: deviceError } = await db
        .from('users')
        .select('id, username')
        .eq('device_id', deviceId)
        .limit(1);
    if (deviceError) throw new Error(deviceError.message);
    const byDevice = (byDeviceRows ?? [])[0] as Pick<UserRow, 'id' | 'username'> | undefined;
    if (byDevice) {
        // This device already belongs to a username. Renaming would let it
        // take over or abandon an account; require an explicit admin action.
        if (byDevice.username !== username) {
            return {
                success: false,
                reason: 'This device is already linked to a different username',
            };
        }
        const { error } = await db
            .from('users')
            .update({ last_active_at: nowIso() })
            .eq('id', byDevice.id);
        if (error) throw new Error(error.message);
        return { success: true };
    }

    const now = nowIso();
    const { error } = await db.from('users').insert({
        convex_id: crypto.randomUUID(),
        convex_created_at: now,
        created_at: now,
        username,
        device_id: deviceId,
        last_active_at: now,
        failed_attempts: 0,
        is_blocked: false,
    });
    if (error) throw new Error(error.message);
    return { success: true };
}

/** api.users.getUserByDevice — the user row bound to the device, if any. */
export async function getUserByDevice(db: SupabaseClient, deviceId: string): Promise<DbUser | null> {
    const { data } = await db.from('users').select('*').eq('device_id', deviceId).limit(1);
    if (!data || data.length === 0) return null;
    return mapUser(data[0] as UserRow);
}

