'use client';

import { useCallback, useEffect, useState } from 'react';
import {
    AlertTriangle,
    CheckCircle2,
    Gauge,
    Loader2,
    PauseCircle,
    Power,
    RefreshCw,
    ShieldOff,
} from 'lucide-react';

type Feature = 'settlement' | 'published-tips' | 'analysis' | 'goals' | 'other';

type SwitchKey = 'predictions' | 'odds';

interface FeatureSwitch {
    key: SwitchKey;
    label: string;
    enabled: boolean;
    used: number;
}

interface FeatureBudget {
    feature: Feature;
    label: string;
    share: number;
    cap: number;
    used: number;
    enabled: boolean;
}

interface HubErrorEntry {
    at: string;
    feature: string;
    endpoint: string;
    status: number | null;
    message: string;
}

interface BudgetSnapshot {
    day: string;
    now: string;
    cap: number;
    used: number;
    remaining: number;
    providerRemaining: number | null;
    effectiveRemaining: number;
    state: {
        disabled: boolean;
        pausedUntil: string | null;
        pausedReason: string | null;
        providerRemaining: number | null;
        recentErrors: HubErrorEntry[];
    };
    providerPaused: boolean;
    features: FeatureBudget[];
    switches: FeatureSwitch[];
    rpm: number;
}

interface Capabilities {
    probedAt: string | null;
    plan: string | null;
    active: boolean | null;
    requestsToday: number | null;
    dailyLimit: number | null;
    fixturesByDate: boolean | null;
    fixturesByIds: boolean | null;
    lastParameter: boolean | null;
    predictions: boolean | null;
    odds: boolean | null;
    details: Record<string, unknown>;
    errors: string[];
}

interface BudgetBlock {
    reason: string;
    message: string;
}

interface BudgetResponse {
    ok?: boolean;
    envDisabled?: boolean;
    snapshot?: BudgetSnapshot;
    capabilities?: Capabilities;
    block?: BudgetBlock | null;
    skipped?: boolean;
    message?: string;
    error?: string;
    pausedUntil?: string;
}

function formatInstant(value: string | null): string {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toUTCString();
}

function pct(used: number, cap: number): number {
    if (cap <= 0) return 0;
    return Math.min(100, Math.round((used / cap) * 100));
}

function CapabilityRow({ label, value }: { label: string; value: boolean | null }) {
    if (value === null) {
        return (
            <div className="flex items-center justify-between gap-3 text-sm">
                <span className="text-zinc-500 dark:text-zinc-400">{label}</span>
                <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">not probed</span>
            </div>
        );
    }
    return (
        <div className="flex items-center justify-between gap-3 text-sm">
            <span className="text-zinc-600 dark:text-zinc-300">{label}</span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${value ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400'}`}>
                {value ? 'available' : 'rejected'}
            </span>
        </div>
    );
}

export default function ApiBudgetPage() {
    const [snapshot, setSnapshot] = useState<BudgetSnapshot | null>(null);
    const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
    const [block, setBlock] = useState<BudgetBlock | null>(null);
    const [envDisabled, setEnvDisabled] = useState(false);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');

    const apply = useCallback((data: BudgetResponse) => {
        if (data.snapshot) setSnapshot(data.snapshot);
        if (data.capabilities) setCapabilities(data.capabilities);
        setBlock(data.block ?? null);
        if (typeof data.envDisabled === 'boolean') setEnvDisabled(data.envDisabled);
    }, []);

    const load = useCallback(async () => {
        try {
            const response = await fetch('/api/admin/api-budget', { cache: 'no-store' });
            const data = (await response.json()) as BudgetResponse;
            if (!response.ok) throw new Error(data.error ?? 'Failed to load API budget');
            apply(data);
            setError('');
        } catch (loadError) {
            setError(loadError instanceof Error ? loadError.message : 'Failed to load API budget');
        } finally {
            setLoading(false);
        }
    }, [apply]);

    useEffect(() => {
        let cancelled = false;
        fetch('/api/admin/api-budget', { cache: 'no-store' })
            .then(async (response) => {
                const data = (await response.json()) as BudgetResponse;
                if (!response.ok) throw new Error(data.error ?? 'Failed to load API budget');
                if (cancelled) return;
                apply(data);
                setError('');
            })
            .catch((loadError: unknown) => {
                if (cancelled) return;
                setError(loadError instanceof Error ? loadError.message : 'Failed to load API budget');
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [apply]);

    const refresh = useCallback(() => {
        setLoading(true);
        setError('');
        setNotice('');
        void load();
    }, [load]);

    const runAction = useCallback(async (action: string, body: Record<string, unknown> = {}) => {
        setBusy(action);
        setError('');
        setNotice('');
        try {
            const response = await fetch('/api/admin/api-budget', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, ...body }),
            });
            const data = (await response.json()) as BudgetResponse;
            if (!response.ok) throw new Error(data.error ?? 'API budget action failed');
            apply(data);
            if (action === 'probe') {
                setNotice(data.skipped
                    ? (data.message ?? 'The probe was skipped.')
                    : 'Capability probe finished (at most 6 requests).');
            } else if (action === 'resume') {
                setNotice('API-Football resumed.');
            } else if (action === 'toggle-feature') {
                setNotice(`${String(body.feature)} ${body.enabled === true ? 'enabled' : 'disabled'}.`);
            } else if (action === 'toggle-switch') {
                setNotice(`${String(body.key)} ${body.enabled === true ? 'enabled' : 'disabled'}.`);
            } else if (action === 'set-disabled') {
                setNotice(body.disabled === true ? 'Kill switch engaged.' : 'Kill switch released.');
            }
        } catch (actionError) {
            setError(actionError instanceof Error ? actionError.message : 'API budget action failed');
        } finally {
            setBusy('');
        }
    }, [apply]);

    const stateLabel = (() => {
        if (envDisabled) return 'Disabled by API_FOOTBALL_DISABLED';
        if (!snapshot) return 'Unknown';
        if (snapshot.state.disabled) return 'Disabled in admin';
        if (snapshot.state.pausedUntil && Date.parse(snapshot.state.pausedUntil) > Date.parse(snapshot.now)) {
            return `Paused until ${formatInstant(snapshot.state.pausedUntil)}`;
        }
        if (snapshot.effectiveRemaining <= 0) return 'Exhausted';
        return 'OK';
    })();

    const stateTone = stateLabel === 'OK'
        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400'
        : stateLabel === 'Unknown'
            ? 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'
            : 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300';

    const suspendedLocked = Boolean(
        snapshot?.state.pausedUntil
        && Date.parse(snapshot.state.pausedUntil) > Date.parse(snapshot.now)
        && (snapshot.state.pausedReason === 'suspended' || snapshot.state.pausedReason === 'quota'),
    );

    if (loading && !snapshot) {
        return (
            <div className="flex h-64 items-center justify-center text-zinc-500 dark:text-zinc-400">
                <Loader2 className="mr-2 animate-spin" size={18} /> Loading API budget…
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="flex items-center gap-2 text-2xl font-bold text-zinc-900 dark:text-zinc-50">
                        <Gauge size={24} className="text-blue-600" /> API Budget
                    </h1>
                    <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
                        Today (UTC): {snapshot?.day ?? '—'} · hard cap {snapshot?.cap ?? '—'} · throttle {snapshot?.rpm ?? '—'} req/min
                    </p>
                </div>
                <div className="flex flex-wrap gap-2">
                    <button
                        onClick={refresh}
                        disabled={loading || busy !== ''}
                        className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} /> Refresh
                    </button>
                    <button
                        onClick={() => void runAction('probe')}
                        disabled={busy !== ''}
                        className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                        title="At most 6 requests: status, fixtures by date, fixtures by ids, fixtures with team + last=5, predictions, odds"
                    >
                        {busy === 'probe' ? <Loader2 size={16} className="animate-spin" /> : <ShieldOff size={16} />}
                        Probe capabilities
                    </button>
                </div>
            </div>

            {error && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0" /> {error}
                </div>
            )}
            {notice && (
                <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                    <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> {notice}
                </div>
            )}
            {block && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
                    <PauseCircle size={16} className="mt-0.5 shrink-0" /> {block.message}
                </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                    <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">State</p>
                    <p className={`mt-2 inline-flex rounded-full px-2 py-1 text-sm font-semibold ${stateTone}`}>{stateLabel}</p>
                    {snapshot?.state.pausedReason && (
                        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                            Reason: {snapshot.state.pausedReason} · until {formatInstant(snapshot.state.pausedUntil)}
                        </p>
                    )}
                </div>
                <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                    <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Our count</p>
                    <p className="mt-2 text-2xl font-bold text-zinc-900 dark:text-zinc-50">
                        {snapshot?.used ?? 0}<span className="text-base font-medium text-zinc-400">/{snapshot?.cap ?? 0}</span>
                    </p>
                    <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{snapshot?.remaining ?? 0} remaining (hard cap)</p>
                </div>
                <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                    <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Provider remaining</p>
                    <p className="mt-2 text-2xl font-bold text-zinc-900 dark:text-zinc-50">
                        {snapshot?.providerRemaining ?? '—'}
                    </p>
                    <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        Effective {snapshot?.effectiveRemaining ?? 0}{snapshot?.providerPaused ? ' · provider says 0' : ''}
                    </p>
                </div>
                <div className="rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900">
                    <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Controls</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                        <button
                            onClick={() => void runAction('set-disabled', { disabled: !(snapshot?.state.disabled ?? false) })}
                            disabled={busy !== '' || envDisabled}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:opacity-50 ${snapshot?.state.disabled ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400'}`}
                            title={envDisabled ? 'API_FOOTBALL_DISABLED=true overrides the admin switch' : undefined}
                        >
                            <Power size={13} /> {snapshot?.state.disabled ? 'Release kill switch' : 'Kill switch'}
                        </button>
                        <button
                            onClick={() => void runAction('resume')}
                            disabled={busy !== '' || suspendedLocked}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-2.5 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-200 disabled:opacity-50 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700"
                            title={suspendedLocked ? 'Refused before 00:00 UTC after a provider suspension' : 'Clear the pause and allow requests again'}
                        >
                            Resume
                        </button>
                    </div>
                    {envDisabled && (
                        <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">
                            API_FOOTBALL_DISABLED=true is set; unset it in the environment.
                        </p>
                    )}
                    {suspendedLocked && (
                        <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                            Resume is refused until {formatInstant(snapshot?.state.pausedUntil ?? null)} (00:00 UTC).
                        </p>
                    )}
                </div>
            </div>

            <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
                <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Daily shares</h2>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                    Disabled shares flow down to the next enabled feature. A feature stops when its share is gone.
                </p>
                <div className="mt-4 space-y-3">
                    {(snapshot?.features ?? []).map((feature) => (
                        <div key={feature.feature} className="rounded-xl border border-zinc-100 p-3 dark:border-zinc-800">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">{feature.label}</p>
                                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                        {feature.share}% share · {feature.used}/{feature.cap} used
                                    </p>
                                </div>
                                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                                    <input
                                        type="checkbox"
                                        checked={feature.enabled}
                                        disabled={busy !== ''}
                                        onChange={(event) => void runAction('toggle-feature', {
                                            feature: feature.feature,
                                            enabled: event.target.checked,
                                        })}
                                        className="h-4 w-4 rounded border-zinc-300 text-blue-600"
                                    />
                                    Enabled
                                </label>
                            </div>
                            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                                <div
                                    className={`h-full rounded-full ${pct(feature.used, feature.cap) >= 100 ? 'bg-rose-500' : 'bg-blue-500'}`}
                                    style={{ width: `${pct(feature.used, feature.cap)}%` }}
                                />
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
                <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Endpoint switches</h2>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                    Predictions and odds are evidence only. Switching one off stops both new requests and cached reads for that endpoint.
                </p>
                <div className="mt-4 space-y-3">
                    {(snapshot?.switches ?? []).map((entry) => (
                        <div key={entry.key} className="rounded-xl border border-zinc-100 p-3 dark:border-zinc-800">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                    <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">{entry.label}</p>
                                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                        {entry.used} request{entry.used === 1 ? '' : 's'} today
                                    </p>
                                </div>
                                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-600 dark:text-zinc-300">
                                    <input
                                        type="checkbox"
                                        checked={entry.enabled}
                                        disabled={busy !== ''}
                                        onChange={(event) => void runAction('toggle-switch', {
                                            key: entry.key,
                                            enabled: event.target.checked,
                                        })}
                                        className="h-4 w-4 rounded border-zinc-300 text-blue-600"
                                    />
                                    Enabled
                                </label>
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
                <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
                    <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Capability probe</h2>
                    {capabilities?.probedAt ? (
                        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                            {formatInstant(capabilities.probedAt)} · plan {capabilities.plan ?? 'unknown'}
                            {capabilities.active === false ? ' · inactive' : ''}
                            {capabilities.requestsToday !== null && capabilities.dailyLimit !== null
                                ? ` · ${capabilities.requestsToday}/${capabilities.dailyLimit} today`
                                : ''}
                        </p>
                    ) : (
                        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Not probed yet. The probe costs at most 6 requests.</p>
                    )}
                    <div className="mt-3 space-y-1.5">
                        <CapabilityRow label="Fixtures by date" value={capabilities?.fixturesByDate ?? null} />
                        <CapabilityRow label="Fixtures by ids" value={capabilities?.fixturesByIds ?? null} />
                        <CapabilityRow label="Fixtures with team + last=5" value={capabilities?.lastParameter ?? null} />
                        <CapabilityRow label="Predictions by fixture" value={capabilities?.predictions ?? null} />
                        <CapabilityRow label="Odds by fixture" value={capabilities?.odds ?? null} />
                    </div>
                    {capabilities && capabilities.errors.length > 0 && (
                        <div className="mt-3 rounded-xl bg-rose-50 p-3 text-xs text-rose-700 dark:bg-rose-950/30 dark:text-rose-300">
                            <p className="font-semibold">Exact error text</p>
                            <ul className="mt-1 list-disc space-y-0.5 pl-4">
                                {capabilities.errors.map((entry, index) => <li key={`${entry}-${index}`}>{entry}</li>)}
                            </ul>
                        </div>
                    )}
                </div>

                <div className="rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
                    <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Last 10 errors</h2>
                    {snapshot && snapshot.state.recentErrors.length > 0 ? (
                        <ul className="mt-3 space-y-2">
                            {snapshot.state.recentErrors.map((entry, index) => (
                                <li key={`${entry.at}-${index}`} className="rounded-xl border border-zinc-100 p-2 text-xs dark:border-zinc-800">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="font-semibold text-zinc-700 dark:text-zinc-200">
                                            {entry.feature} · {entry.endpoint}
                                        </span>
                                        <span className="text-zinc-400">
                                            {formatInstant(entry.at)}{entry.status !== null ? ` · HTTP ${entry.status}` : ''}
                                        </span>
                                    </div>
                                    <p className="mt-1 break-words text-zinc-600 dark:text-zinc-300">{entry.message}</p>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">No errors recorded today.</p>
                    )}
                </div>
            </div>
        </div>
    );
}
