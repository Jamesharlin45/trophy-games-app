import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { recordAudit } from '@/lib/db/audit';
import {
    API_FOOTBALL_FEATURES,
    API_FOOTBALL_SWITCHES,
    ResumeRefusedError,
    getApiFootballBlockMessage,
    getApiFootballBudgetSnapshot,
    getApiFootballCapabilities,
    isApiFootballDisabledByEnv,
    resumeApiFootball,
    runApiFootballCapabilityProbe,
    setApiFootballDisabled,
    setApiFootballFeatureEnabled,
    setApiFootballSwitch,
    type ApiFootballFeature,
    type ApiFootballSwitchKey,
} from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function isFeature(value: unknown): value is ApiFootballFeature {
    return typeof value === 'string' && (API_FOOTBALL_FEATURES as readonly string[]).includes(value);
}

function isSwitch(value: unknown): value is ApiFootballSwitchKey {
    return typeof value === 'string' && (API_FOOTBALL_SWITCHES as readonly string[]).includes(value);
}

async function payload(db: NonNullable<ReturnType<typeof createDb>>) {
    const [snapshot, capabilities, block] = await Promise.all([
        getApiFootballBudgetSnapshot(db),
        getApiFootballCapabilities(db),
        getApiFootballBlockMessage(db),
    ]);
    return {
        ok: true,
        envDisabled: isApiFootballDisabledByEnv(),
        snapshot,
        capabilities,
        block,
    };
}

// GET /api/admin/api-budget — read-only status. Never calls API-Football.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    try {
        return NextResponse.json(await payload(db));
    } catch (error) {
        console.error('[Admin API Budget] Failed to read status:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Failed to read API budget' },
            { status: 500 },
        );
    }
}

// POST /api/admin/api-budget — probe, feature toggles, kill switch, resume.
export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: Record<string, unknown>;
    try {
        body = (await request.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const action = typeof body.action === 'string' ? body.action : '';

    try {
        if (action === 'probe') {
            const block = await getApiFootballBlockMessage(db);
            if (block) {
                return NextResponse.json({
                    ...(await payload(db)),
                    skipped: true,
                    reason: block.reason,
                    message: block.message,
                });
            }
            const capabilities = await runApiFootballCapabilityProbe(db);
            await recordAudit(db, {
                action: 'api-football-probe',
                targetType: 'api_capabilities',
                metadata: { plan: capabilities.plan, active: capabilities.active },
            });
            return NextResponse.json({
                ...(await payload(db)),
                skipped: false,
            });
        }

        if (action === 'toggle-feature') {
            if (!isFeature(body.feature)) {
                return NextResponse.json({ error: 'Unknown feature' }, { status: 400 });
            }
            if (typeof body.enabled !== 'boolean') {
                return NextResponse.json({ error: 'enabled must be a boolean' }, { status: 400 });
            }
            await setApiFootballFeatureEnabled(db, body.feature, body.enabled);
            await recordAudit(db, {
                action: 'api-football-feature',
                targetType: 'api_state',
                targetId: body.feature,
                metadata: { enabled: body.enabled },
            });
            return NextResponse.json(await payload(db));
        }

        if (action === 'toggle-switch') {
            if (!isSwitch(body.key)) {
                return NextResponse.json({ error: 'Unknown switch' }, { status: 400 });
            }
            if (typeof body.enabled !== 'boolean') {
                return NextResponse.json({ error: 'enabled must be a boolean' }, { status: 400 });
            }
            await setApiFootballSwitch(db, body.key, body.enabled);
            await recordAudit(db, {
                action: 'api-football-switch',
                targetType: 'api_state',
                targetId: body.key,
                metadata: { enabled: body.enabled },
            });
            return NextResponse.json(await payload(db));
        }

        if (action === 'set-disabled') {
            if (typeof body.disabled !== 'boolean') {
                return NextResponse.json({ error: 'disabled must be a boolean' }, { status: 400 });
            }
            await setApiFootballDisabled(db, body.disabled);
            await recordAudit(db, {
                action: body.disabled ? 'api-football-kill-switch-on' : 'api-football-kill-switch-off',
                targetType: 'api_state',
            });
            return NextResponse.json(await payload(db));
        }

        if (action === 'resume') {
            await resumeApiFootball(db);
            await recordAudit(db, {
                action: 'api-football-resume',
                targetType: 'api_state',
            });
            return NextResponse.json(await payload(db));
        }

        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    } catch (error) {
        if (error instanceof ResumeRefusedError) {
            return NextResponse.json(
                { error: error.message, pausedUntil: error.pausedUntil, ...(await payload(db)) },
                { status: 409 },
            );
        }
        console.error('[Admin API Budget] Action failed:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'API budget action failed' },
            { status: 500 },
        );
    }
}
