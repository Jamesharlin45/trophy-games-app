'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    Activity,
    AlertTriangle,
    BarChart3,
    Check,
    ChevronDown,
    ChevronUp,
    CloudDownload,
    Crown,
    DollarSign,
    Loader2,
    RefreshCw,
    Save,
    Search,
    Trash2,
    Unlock,
    Wand2,
} from 'lucide-react';
import { toast } from 'sonner';
import { MAX_MATCHES_PER_RUN, REQUESTS_PER_MATCH_ESTIMATE, EXACT_REQUESTS_PER_MATCH_ESTIMATE } from '@/lib/goals/constants';
import type {
    GoalFixture,
    GoalHeadline,
    GoalPrediction,
    GoalPredictionCard,
    GoalPick,
    GoalsRunResult,
} from '@/lib/goals/types';

interface AccessStatus {
    plan: string | null;
    active: boolean | null;
    requestsToday: number | null;
    dailyLimit: number | null;
    remaining: number | null;
    notes: string[];
    errors: string[];
}

interface SaveDraftResponse {
    success?: boolean;
    prediction?: GoalPrediction;
    error?: string;
}

interface PublishResponse {
    ok: boolean;
    status: 'published' | 'needs_confirmation' | 'failed';
    predictionId: string;
    reason?: string;
}

const TIERS = [
    { tier: 'free', label: 'Free', icon: <Unlock size={13} />, cls: 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200' },
    { tier: 'vip', label: 'VIP', icon: <Crown size={13} />, cls: 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200 dark:bg-yellow-900/30 dark:text-yellow-300' },
    { tier: 'paid', label: 'Paid', icon: <DollarSign size={13} />, cls: 'bg-blue-100 text-blue-800 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-300' },
] as const;

const CONFIDENCE_CLS: Record<string, string> = {
    high: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400',
    medium: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    low: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400',
};

function utcDate(offsetDays: number): string {
    const now = new Date();
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays),
    ).toISOString().slice(0, 10);
}

function pct(value: number): string {
    return `${Math.round(value * 100)}%`;
}

function kickoffTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function Crest({ src, name, className }: { src?: string; name: string; className?: string }) {
    if (!src) {
        return (
            <span className={`inline-flex items-center justify-center rounded-full bg-zinc-200 font-bold uppercase text-zinc-500 dark:bg-zinc-700 dark:text-zinc-300 ${className ?? ''}`} title={name}>
                {name.slice(0, 2)}
            </span>
        );
    }
    return (
        <span
            role="img"
            aria-label={`${name} crest`}
            title={name}
            className={`inline-block bg-contain bg-center bg-no-repeat ${className ?? ''}`}
            style={{ backgroundImage: `url("${src.replace(/"/g, '%22')}")` }}
        />
    );
}

function TrendBadge({ trend }: { trend: 'up' | 'down' | 'flat' }) {
    const cls = trend === 'up'
        ? 'text-emerald-600 dark:text-emerald-400'
        : trend === 'down'
            ? 'text-rose-600 dark:text-rose-400'
            : 'text-zinc-500 dark:text-zinc-400';
    return <span className={`font-semibold ${cls}`}>{trend === 'up' ? '↑ up' : trend === 'down' ? '↓ down' : '→ flat'}</span>;
}

function PickBadge({ pick }: { pick: GoalPick }) {
    return (
        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${CONFIDENCE_CLS[pick.confidence] ?? ''}`}>
            {pick.confidence} · {pct(pick.probability)}
        </span>
    );
}

function draftPayload(prediction: GoalPrediction) {
    return {
        matchId: prediction.matchId,
        externalId: prediction.externalId,
        homeLast5: prediction.homeLast5,
        awayLast5: prediction.awayLast5,
        model: prediction.model,
        picks: prediction.picks,
        ai: prediction.ai,
    };
}

export default function GoalsPredictorPage() {
    const [date, setDate] = useState(utcDate(0));
    const [fixtures, setFixtures] = useState<GoalFixture[]>([]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [cards, setCards] = useState<GoalPredictionCard[]>([]);
    const [savedIds, setSavedIds] = useState<Record<string, string>>({});
    const [headlines, setHeadlines] = useState<Record<string, GoalHeadline>>({});
    const [expanded, setExpanded] = useState<Record<string, boolean>>({});
    const [search, setSearch] = useState('');
    const [leagueFilter, setLeagueFilter] = useState('all');
    const [useAi, setUseAi] = useState(true);
    const [sameLeagueOnly, setSameLeagueOnly] = useState(false);
    const [exactSequences, setExactSequences] = useState(false);
    const [loadingFixtures, setLoadingFixtures] = useState(false);
    const [running, setRunning] = useState(false);
    const [runProvider, setRunProvider] = useState<'gemini' | 'openrouter'>('gemini');
    const [savingId, setSavingId] = useState<string | null>(null);
    const [publishingId, setPublishingId] = useState<string | null>(null);
    const [runErrors, setRunErrors] = useState<string[]>([]);
    const [access, setAccess] = useState<AccessStatus | null>(null);
    const [accessLoading, setAccessLoading] = useState(false);

    const loadFixtures = useCallback(async (targetDate: string) => {
        setLoadingFixtures(true);
        setCards([]);
        setSavedIds({});
        setRunErrors([]);
        setSelected(new Set());
        try {
            const res = await fetch(`/api/admin/goals/fixtures?date=${targetDate}`, { cache: 'no-store' });
            const data = (await res.json()) as { fixtures?: GoalFixture[]; error?: string };
            if (!res.ok) throw new Error(data.error ?? 'Failed to load fixtures');
            setFixtures(data.fixtures ?? []);
        } catch (error) {
            setFixtures([]);
            toast.error(error instanceof Error ? error.message : 'Failed to load fixtures');
        }
        setLoadingFixtures(false);
    }, []);

    const loadAccess = useCallback(async (announce: boolean) => {
        setAccessLoading(true);
        try {
            const res = await fetch('/api/admin/goals/access', { cache: 'no-store' });
            const data = (await res.json()) as AccessStatus & { error?: string };
            if (!res.ok) throw new Error(data.error ?? 'Failed to read API access');
            setAccess(data);
            if (announce) toast.success('API access checked');
        } catch (error) {
            if (announce) toast.error(error instanceof Error ? error.message : 'Failed to read API access');
        }
        setAccessLoading(false);
    }, []);

    useEffect(() => {
        async function initialize() {
            await loadFixtures(date);
        }
        void initialize();
    }, [date, loadFixtures]);

    useEffect(() => {
        async function initialize() {
            await loadAccess(false);
        }
        void initialize();
    }, [loadAccess]);

    const leagues = useMemo(() => {
        const names = new Set<string>();
        for (const fixture of fixtures) if (fixture.league) names.add(fixture.league);
        return [...names].sort((a, b) => a.localeCompare(b));
    }, [fixtures]);

    const visibleFixtures = useMemo(() => {
        const term = search.trim().toLowerCase();
        return fixtures.filter((fixture) => {
            if (leagueFilter !== 'all' && fixture.league !== leagueFilter) return false;
            if (!term) return true;
            return (
                fixture.homeTeam.toLowerCase().includes(term) ||
                fixture.awayTeam.toLowerCase().includes(term) ||
                fixture.league.toLowerCase().includes(term)
            );
        });
    }, [fixtures, search, leagueFilter]);

    const estimatedRequests = selected.size * (exactSequences
        ? EXACT_REQUESTS_PER_MATCH_ESTIMATE
        : REQUESTS_PER_MATCH_ESTIMATE);

    const toggleSelected = useCallback((id: string) => {
        setSelected((previous) => {
            const next = new Set(previous);
            if (next.has(id)) {
                next.delete(id);
            } else if (next.size >= MAX_MATCHES_PER_RUN) {
                toast.error(`A run is limited to ${MAX_MATCHES_PER_RUN} matches.`);
            } else {
                next.add(id);
            }
            return next;
        });
    }, []);

    const runIds = useCallback(async (ids: string[], replaceFixtureId?: string, provider: 'gemini' | 'openrouter' = 'gemini') => {
        if (ids.length === 0) {
            toast.error('Select at least one fixture.');
            return;
        }
        setRunning(true);
        setRunProvider(provider);
        setRunErrors([]);
        if (!replaceFixtureId) setCards([]);
        try {
            const res = await fetch('/api/admin/goals/run', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    date,
                    matchIds: ids,
                    useAi,
                    sameLeagueOnly,
                    exactSequences,
                    provider,
                }),
            });
            const data = (await res.json()) as GoalsRunResult & { error?: string };
            if (!res.ok) throw new Error(data.error ?? 'Failed to run the goals model');
            const nextCards = Array.isArray(data.cards) ? data.cards : [];
            if (replaceFixtureId) {
                setCards((previous) => previous.map((card) => (
                    card.fixture.id === replaceFixtureId && nextCards[0] ? nextCards[0] : card
                )));
            } else {
                setCards(nextCards);
            }
            const errors = [...(data.errors ?? [])];
            if (data.budgetStopped) errors.push(data.budgetStopped);
            setRunErrors(errors);
            if (data.remaining !== null && data.remaining !== undefined) {
                setAccess((previous) => (previous ? { ...previous, remaining: data.remaining } : previous));
            }
            toast.success(`Generated ${nextCards.length} prediction card${nextCards.length === 1 ? '' : 's'}`);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Failed to run the goals model');
        }
        setRunning(false);
    }, [date, useAi, sameLeagueOnly, exactSequences]);

    const runSelected = useCallback((provider: 'gemini' | 'openrouter' = 'gemini') => {
        void runIds([...selected], undefined, provider);
    }, [runIds, selected]);

    const runOne = useCallback((fixtureId: string) => {
        void runIds([fixtureId], fixtureId, runProvider);
    }, [runIds, runProvider]);

    const saveDraft = useCallback(async (card: GoalPredictionCard) => {
        if (!card.prediction) return;
        setSavingId(card.fixture.id);
        try {
            const res = await fetch('/api/admin/goals/predictions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'save-draft', draft: draftPayload(card.prediction) }),
            });
            const data = (await res.json()) as SaveDraftResponse;
            if (!res.ok || !data.prediction) throw new Error(data.error ?? 'Failed to save draft');
            setSavedIds((previous) => ({ ...previous, [card.fixture.id]: data.prediction!.id }));
            setCards((previous) => previous.map((entry) => (
                entry.fixture.id === card.fixture.id ? { ...entry, prediction: data.prediction! } : entry
            )));
            toast.success('Draft saved');
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Failed to save draft');
        }
        setSavingId(null);
    }, []);

    const publish = useCallback(async (card: GoalPredictionCard, tier: 'free' | 'vip' | 'paid') => {
        if (!card.prediction) return;
        const headline = headlines[card.fixture.id] ?? 'correct_score';
        const predictionId = card.prediction.id || savedIds[card.fixture.id] || '';
        setPublishingId(card.fixture.id);
        try {
            const send = async (replace: boolean): Promise<{ response: Response; data: PublishResponse }> => {
                const response = await fetch('/api/admin/goals/predictions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        action: 'publish',
                        predictionId: predictionId || undefined,
                        draft: predictionId ? undefined : draftPayload(card.prediction!),
                        tier,
                        headline,
                        replace,
                    }),
                });
                return { response, data: (await response.json()) as PublishResponse };
            };

            let { response, data } = await send(false);
            if (response.status === 409) {
                const confirmed = window.confirm(data.reason ?? 'Replace the existing published AI pick?');
                if (!confirmed) {
                    setPublishingId(null);
                    return;
                }
                ({ response, data } = await send(true));
            }
            if (!response.ok || !data.ok) throw new Error(data.reason ?? 'Failed to publish');

            const storedId = data.predictionId || predictionId;
            if (storedId) setSavedIds((previous) => ({ ...previous, [card.fixture.id]: storedId }));
            setCards((previous) => previous.map((entry) => {
                if (entry.fixture.id !== card.fixture.id || !entry.prediction) return entry;
                return {
                    ...entry,
                    fixture: {
                        ...entry.fixture,
                        hasPrediction: true,
                        predictionSource: 'goals-predictor',
                        tier,
                    },
                    prediction: {
                        ...entry.prediction,
                        id: storedId || entry.prediction.id,
                        status: 'published',
                        tier,
                        publishedAt: new Date().toISOString(),
                    },
                };
            }));
            toast.success(`Published as ${tier.toUpperCase()}`);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Failed to publish');
        }
        setPublishingId(null);
    }, [headlines, savedIds]);

    const remove = useCallback(async (card: GoalPredictionCard) => {
        const predictionId = card.prediction?.id || savedIds[card.fixture.id];
        if (predictionId) {
            try {
                const res = await fetch('/api/admin/goals/predictions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ action: 'remove', predictionId }),
                });
                const data = (await res.json()) as { error?: string };
                if (!res.ok) throw new Error(data.error ?? 'Failed to remove prediction');
            } catch (error) {
                toast.error(error instanceof Error ? error.message : 'Failed to remove prediction');
                return;
            }
        }
        setCards((previous) => previous.filter((entry) => entry.fixture.id !== card.fixture.id));
        setSavedIds((previous) => {
            const next = { ...previous };
            delete next[card.fixture.id];
            return next;
        });
        toast.success('Prediction removed');
    }, [savedIds]);

    return (
        <div className="mx-auto max-w-7xl space-y-6 p-4 lg:p-8">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="flex items-center gap-2 text-2xl font-bold text-zinc-900 dark:text-zinc-50">
                        <Wand2 size={22} className="text-blue-600" /> Goals Predictor
                    </h1>
                    <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
                        Deterministic correct-score and over/under model built from each team&apos;s last five home/away results.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => void loadAccess(true)}
                    disabled={accessLoading}
                    className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 shadow-sm hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                    {accessLoading ? <Loader2 size={15} className="animate-spin" /> : <Activity size={15} />}
                    Test API access
                </button>
            </div>

            {access && (
                <div className="rounded-2xl border border-zinc-200 bg-white p-4 text-sm shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                        <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                            Plan: {access.plan ?? 'unknown'}
                        </span>
                        <span className="text-zinc-600 dark:text-zinc-300">
                            {access.requestsToday ?? '?'} / {access.dailyLimit ?? '?'} used today
                        </span>
                        <span className="text-zinc-600 dark:text-zinc-300">
                            {access.remaining ?? '?'} requests left
                        </span>
                    </div>
                    <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-zinc-500 dark:text-zinc-400">
                        {access.notes.map((note) => <li key={note}>{note}</li>)}
                    </ul>
                </div>
            )}

            <div className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <div className="flex flex-wrap items-end gap-3">
                    <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                        Date
                        <input
                            type="date"
                            value={date}
                            min={utcDate(0)}
                            max={utcDate(1)}
                            onChange={(event) => setDate(event.target.value || utcDate(0))}
                            className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                        />
                    </label>
                    <div className="flex gap-2 pb-0.5">
                        <button type="button" onClick={() => setDate(utcDate(0))} className={`rounded-lg px-3 py-2 text-xs font-semibold ${date === utcDate(0) ? 'bg-blue-600 text-white' : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'}`}>Today</button>
                        <button type="button" onClick={() => setDate(utcDate(1))} className={`rounded-lg px-3 py-2 text-xs font-semibold ${date === utcDate(1) ? 'bg-blue-600 text-white' : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'}`}>Tomorrow</button>
                    </div>
                    <label className="flex flex-col gap-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                        League
                        <select
                            value={leagueFilter}
                            onChange={(event) => setLeagueFilter(event.target.value)}
                            className="min-w-40 rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                        >
                            <option value="all">All leagues</option>
                            {leagues.map((league) => <option key={league} value={league}>{league}</option>)}
                        </select>
                    </label>
                    <label className="relative flex flex-1 flex-col gap-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                        Search
                        <Search size={14} className="absolute bottom-3 left-3 text-zinc-400" />
                        <input
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder="Team or league"
                            className="rounded-xl border border-zinc-200 bg-white py-2 pl-9 pr-3 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
                        />
                    </label>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-zinc-600 dark:text-zinc-300">
                    <label className="inline-flex items-center gap-2">
                        <input type="checkbox" checked={useAi} onChange={(event) => setUseAi(event.target.checked)} className="h-4 w-4 rounded" />
                        Use AI explanation
                    </label>
                    <label className="inline-flex items-center gap-2">
                        <input type="checkbox" checked={sameLeagueOnly} onChange={(event) => setSameLeagueOnly(event.target.checked)} className="h-4 w-4 rounded" />
                        Same league only
                    </label>
                    <span className="inline-flex items-center gap-2 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/20 dark:text-emerald-300">
                        DB cache → Gemini/OpenRouter fallback only (no API-Football calls during run)
                    </span>
                    <span className="ml-auto inline-flex items-center gap-2">
                        <span className="font-semibold text-zinc-900 dark:text-zinc-100">Selected {selected.size} / {MAX_MATCHES_PER_RUN}</span>
                        <span className="text-zinc-500 dark:text-zinc-400">·</span>
                        <span>Uses 24h cached team form; Gemini web search only when missing</span>
                    </span>
                </div>

                <div className="mt-4 max-h-96 overflow-y-auto rounded-xl border border-zinc-100 dark:border-zinc-800">
                    {loadingFixtures ? (
                        <div className="flex items-center gap-2 p-6 text-sm text-zinc-500"><Loader2 size={16} className="animate-spin" /> Loading stored fixtures…</div>
                    ) : visibleFixtures.length === 0 ? (
                        <div className="p-6 text-sm text-zinc-500">No stored non-finished fixtures for this date. Fixtures are loaded from the DB only (sync fixtures from the normal fixtures/sync flow).</div>
                    ) : (
                        <table className="w-full text-left text-sm">
                            <thead className="sticky top-0 bg-zinc-50 text-[11px] uppercase tracking-wide text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
                                <tr>
                                    <th className="w-10 px-3 py-2" />
                                    <th className="px-3 py-2">Fixture</th>
                                    <th className="px-3 py-2">League</th>
                                    <th className="px-3 py-2">Kickoff</th>
                                    <th className="px-3 py-2">Status</th>
                                    <th className="px-3 py-2">Pick</th>
                                </tr>
                            </thead>
                            <tbody>
                                {visibleFixtures.map((fixture) => {
                                    const checked = selected.has(fixture.id);
                                    return (
                                        <tr key={fixture.id} className={`border-t border-zinc-100 dark:border-zinc-800 ${checked ? 'bg-blue-50/60 dark:bg-blue-950/20' : ''}`}>
                                            <td className="px-3 py-2">
                                                <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    onChange={() => toggleSelected(fixture.id)}
                                                    className="h-4 w-4 rounded"
                                                    aria-label={`Select ${fixture.homeTeam} vs ${fixture.awayTeam}`}
                                                />
                                            </td>
                                            <td className="px-3 py-2">
                                                <div className="flex items-center gap-2 font-medium text-zinc-900 dark:text-zinc-100">
                                                    <Crest src={fixture.homeLogo} name={fixture.homeTeam} className="h-5 w-5" />
                                                    <span>{fixture.homeTeam}</span>
                                                    <span className="text-zinc-400">v</span>
                                                    <span>{fixture.awayTeam}</span>
                                                    <Crest src={fixture.awayLogo} name={fixture.awayTeam} className="h-5 w-5" />
                                                </div>
                                                {(fixture.homeTeamId === null || fixture.awayTeamId === null) && (
                                                    <span className="text-[11px] text-amber-600 dark:text-amber-400">Missing API team ids</span>
                                                )}
                                            </td>
                                            <td className="px-3 py-2 text-zinc-600 dark:text-zinc-300">{fixture.league}</td>
                                            <td className="px-3 py-2 text-zinc-600 dark:text-zinc-300">{kickoffTime(fixture.kickoff)}</td>
                                            <td className="px-3 py-2 text-zinc-600 dark:text-zinc-300">{fixture.status}</td>
                                            <td className="px-3 py-2">
                                                {fixture.hasPrediction ? (
                                                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                                                        {fixture.predictionSource === 'goals-predictor' ? 'Goals' : 'AI'} · {fixture.tier ?? 'untiered'}
                                                    </span>
                                                ) : (
                                                    <span className="text-[11px] text-zinc-400">None</span>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    )}
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => runSelected('gemini')}
                        disabled={running || selected.size === 0}
                        className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
                    >
                        {running && runProvider === 'gemini' ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
                        Run with Gemini {selected.size > 0 ? `(${selected.size})` : ''}
                    </button>
                    <button
                        type="button"
                        onClick={() => runSelected('openrouter')}
                        disabled={running || selected.size === 0}
                        className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                    >
                        {running && runProvider === 'openrouter' ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
                        Run with OpenRouter (Free) {selected.size > 0 ? `(${selected.size})` : ''}
                    </button>
                    <button type="button" onClick={() => void loadFixtures(date)} disabled={loadingFixtures} className="inline-flex items-center gap-2 rounded-xl border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800">
                        <CloudDownload size={15} /> Reload fixtures
                    </button>
                    <button type="button" onClick={() => setSelected(new Set(visibleFixtures.slice(0, MAX_MATCHES_PER_RUN).map((fixture) => fixture.id)))} className="rounded-xl px-2 py-1 text-xs font-semibold text-blue-600 hover:underline">
                        Select first {MAX_MATCHES_PER_RUN}
                    </button>
                    <button type="button" onClick={() => setSelected(new Set())} className="rounded-xl px-2 py-1 text-xs font-semibold text-zinc-500 hover:underline">
                        Clear
                    </button>
                </div>
            </div>

            {runErrors.length > 0 && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/20 dark:text-amber-300">
                    <div className="mb-1 flex items-center gap-2 font-semibold"><AlertTriangle size={15} /> Run warnings</div>
                    <ul className="list-disc space-y-1 pl-5">
                        {runErrors.map((message, index) => <li key={`${message}-${index}`}>{message}</li>)}
                    </ul>
                </div>
            )}

            {cards.map((card) => {
                const prediction = card.prediction;
                const fixtureId = card.fixture.id;
                const isExpanded = expanded[fixtureId] ?? true;
                const headline = headlines[fixtureId] ?? 'correct_score';
                const headlinePick = prediction
                    ? headline === 'over_under' ? prediction.picks.overUnder : prediction.picks.correctScore
                    : null;
                return (
                    <div key={fixtureId} className="overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                        <div className="flex flex-wrap items-center gap-3 border-b border-zinc-100 p-4 dark:border-zinc-800">
                            <BarChart3 size={18} className="text-blue-600" />
                            <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2 font-semibold text-zinc-900 dark:text-zinc-100">
                                    <Crest src={card.fixture.homeLogo} name={card.fixture.homeTeam} className="h-5 w-5" />
                                    {card.fixture.homeTeam} <span className="text-zinc-400">v</span> {card.fixture.awayTeam}
                                    <Crest src={card.fixture.awayLogo} name={card.fixture.awayTeam} className="h-5 w-5" />
                                </div>
                                <div className="text-xs text-zinc-500 dark:text-zinc-400">
                                    {card.fixture.league} · {kickoffTime(card.fixture.kickoff)} · {card.fixture.status}
                                </div>
                            </div>
                            {prediction && (
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                        card.usedOpenRouterFallback || card.sequenceSource === 'openrouter'
                                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                                            : (card.usedGeminiFallback || card.sequenceSource === 'gemini' || card.sequenceSource === 'mixed')
                                                ? 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300'
                                                : 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                                    }`}>
                                        {card.usedOpenRouterFallback || card.sequenceSource === 'openrouter'
                                            ? 'OpenRouter web fallback'
                                            : (card.usedGeminiFallback || card.sequenceSource === 'gemini' || card.sequenceSource === 'mixed')
                                                ? 'Gemini web fallback'
                                                : 'DB cache'}
                                    </span>
                                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${CONFIDENCE_CLS[prediction.picks.correctScore.confidence] ?? ''}`}>
                                        Primary: CS {prediction.picks.correctScore.selection} ({pct(prediction.picks.correctScore.probability)})
                                    </span>
                                    <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                                        {prediction.model.home.found}/5 home · {prediction.model.away.found}/5 away
                                    </span>
                                    <button type="button" onClick={() => setExpanded((previous) => ({ ...previous, [fixtureId]: !isExpanded }))} className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800">
                                        {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                                    </button>
                                </div>
                            )}
                        </div>

                        {card.error ? (
                            <div className="p-4 text-sm text-rose-600 dark:text-rose-400">{card.error}</div>
                        ) : prediction && isExpanded ? (
                            <div className="space-y-4 p-4">
                                {(card.usedGeminiFallback || card.usedOpenRouterFallback || card.sequenceSource === 'gemini' || card.sequenceSource === 'openrouter' || card.sequenceSource === 'mixed') && (
                                    <div className={`flex items-start gap-2 rounded-xl p-3 text-xs ${
                                        card.usedOpenRouterFallback || card.sequenceSource === 'openrouter'
                                            ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-300'
                                            : 'bg-violet-50 text-violet-800 dark:bg-violet-950/20 dark:text-violet-300'
                                    }`}>
                                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                                        <span>
                                            {card.usedOpenRouterFallback || card.sequenceSource === 'openrouter' ? 'OpenRouter' : 'Gemini'} web-search fallback was used because cached form was missing or incomplete. Fetched team form was cached in DB for 24 hours.
                                            {card.fallbackNote ? ` ${card.fallbackNote}` : ''}
                                        </span>
                                    </div>
                                )}
                                {card.missingFields && card.missingFields.length > 0 && (
                                    <div className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                                        <span>Data warning: {card.missingFields.join(', ')}.</span>
                                    </div>
                                )}
                                {(prediction.model.home.found < 5 || prediction.model.away.found < 5) && (
                                    <div className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-xs text-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
                                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                                        <span>
                                            Completeness: {prediction.model.home.found} of 5 home matches and {prediction.model.away.found} of 5 away matches found. Short samples are shrunk to the league average.
                                        </span>
                                    </div>
                                )}

                                <div className="grid gap-3 md:grid-cols-2">
                                    {[prediction.model.home, prediction.model.away].map((form) => (
                                        <div key={`${form.teamId}-${form.venue}`} className="rounded-xl border border-zinc-100 p-3 dark:border-zinc-800">
                                            <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                                                <span>{form.venue === 'home' ? 'Home team · home form' : 'Away team · away form'}</span>
                                                <span>{form.found} of {form.requested} found</span>
                                            </div>
                                            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                                                <span>GF {form.goalsForAvg} / GA {form.goalsAgainstAvg}</span>
                                                <span>weighted {form.weightedGoalsFor} / {form.weightedGoalsAgainst}</span>
                                                <span>trend <TrendBadge trend={form.trend} /></span>
                                            </div>
                                            <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">{form.trendDetail}</p>
                                            <ul className="mt-2 space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
                                                {form.sequence.length === 0 ? <li className="text-zinc-400">No qualifying matches.</li> : form.sequence.map((line, index) => <li key={`${form.teamId}-${index}`}>{line}</li>)}
                                            </ul>
                                        </div>
                                    ))}
                                </div>

                                <div className="flex flex-wrap items-center gap-3 text-sm">
                                    <span className="rounded-lg bg-zinc-100 px-3 py-1 font-semibold text-zinc-800 dark:bg-zinc-800 dark:text-zinc-100">
                                        Expected goals {prediction.model.lambdaHome} – {prediction.model.lambdaAway}
                                    </span>
                                    <span className="text-xs text-zinc-500 dark:text-zinc-400">League avg {prediction.model.leagueAverageGoals} · Dixon-Coles ρ {prediction.model.dixonColesRho}</span>
                                </div>

                                <div className="grid gap-4 lg:grid-cols-2">
                                    <div>
                                        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Top 5 correct scores</h3>
                                        <div className="space-y-1.5">
                                            {prediction.model.topScores.map((score) => (
                                                <div key={score.score} className="flex items-center gap-2 text-xs">
                                                    <span className={`w-10 font-semibold ${score.score === prediction.picks.correctScore.selection ? 'text-blue-600 dark:text-blue-400' : 'text-zinc-600 dark:text-zinc-300'}`}>{score.score}</span>
                                                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                                                        <div className="h-full rounded-full bg-blue-500" style={{ width: `${Math.max(2, Math.round(score.probability * 100))}%` }} />
                                                    </div>
                                                    <span className="w-10 text-right text-zinc-500 dark:text-zinc-400">{pct(score.probability)}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                    <div>
                                        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Over / under</h3>
                                        <table className="w-full text-xs">
                                            <thead className="text-zinc-500 dark:text-zinc-400">
                                                <tr><th className="py-1 text-left">Line</th><th className="py-1 text-right">Over</th><th className="py-1 text-right">Under</th></tr>
                                            </thead>
                                            <tbody>
                                                {prediction.model.overUnder.map((entry) => {
                                                    const selected = prediction.picks.overUnder.line === entry.line
                                                        ? prediction.picks.overUnder.selection
                                                        : null;
                                                    return (
                                                        <tr key={entry.line} className="border-t border-zinc-100 dark:border-zinc-800">
                                                            <td className="py-1 font-medium text-zinc-700 dark:text-zinc-200">{entry.line}</td>
                                                            <td className={`py-1 text-right ${selected === 'over' ? 'font-bold text-blue-600 dark:text-blue-400' : 'text-zinc-600 dark:text-zinc-300'}`}>{pct(entry.over)}</td>
                                                            <td className={`py-1 text-right ${selected === 'under' ? 'font-bold text-blue-600 dark:text-blue-400' : 'text-zinc-600 dark:text-zinc-300'}`}>{pct(entry.under)}</td>
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>

                                <div className="grid gap-3 md:grid-cols-2">
                                    <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/40 dark:bg-blue-950/20">
                                        <div className="flex items-center justify-between">
                                            <span className="text-xs font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-300">Primary pick · Correct score</span>
                                            <PickBadge pick={prediction.picks.correctScore} />
                                        </div>
                                        <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-100">{prediction.picks.correctScore.pick}</p>
                                    </div>
                                    <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-800/50">
                                        <div className="flex items-center justify-between">
                                            <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Secondary · Over / under</span>
                                            <PickBadge pick={prediction.picks.overUnder} />
                                        </div>
                                        <p className="mt-1 text-base font-bold text-zinc-900 dark:text-zinc-100">{prediction.picks.overUnder.pick}</p>
                                    </div>
                                </div>

                                <div className="rounded-xl border border-zinc-100 p-3 dark:border-zinc-800">
                                    <div className="flex items-center justify-between">
                                        <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">AI explanation</span>
                                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${prediction.ai?.used ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'}`}>
                                            {prediction.ai?.used ? (card.usedOpenRouterFallback ? 'OpenRouter web search' : card.usedGeminiFallback ? 'Gemini web search' : 'AI used') : 'Deterministic fallback'}
                                        </span>
                                    </div>
                                    {prediction.ai?.used ? (
                                        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-zinc-600 dark:text-zinc-300">
                                            {prediction.ai.reasoning.map((line, index) => <li key={`${line}-${index}`}>{line}</li>)}
                                        </ul>
                                    ) : (
                                        <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                                            {prediction.ai?.error ?? 'AI explanation unavailable; deterministic picks are shown.'}
                                        </p>
                                    )}
                                    <ul className="mt-2 list-disc space-y-1 border-t border-zinc-100 pl-5 pt-2 text-[11px] text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
                                        {prediction.model.reasoning.map((line, index) => <li key={`${line}-${index}`}>{line}</li>)}
                                    </ul>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-3 dark:border-zinc-800">
                                    <span className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Headline pick</span>
                                    <label className="inline-flex items-center gap-1 text-xs text-zinc-600 dark:text-zinc-300">
                                        <input type="radio" checked={headline === 'correct_score'} onChange={() => setHeadlines((previous) => ({ ...previous, [fixtureId]: 'correct_score' }))} />
                                        Correct score
                                    </label>
                                    <label className="inline-flex items-center gap-1 text-xs text-zinc-600 dark:text-zinc-300">
                                        <input type="radio" checked={headline === 'over_under'} onChange={() => setHeadlines((previous) => ({ ...previous, [fixtureId]: 'over_under' }))} />
                                        Over / under
                                    </label>
                                    {headlinePick && <span className="text-xs text-zinc-500 dark:text-zinc-400">App pick: <strong className="text-zinc-800 dark:text-zinc-100">{headlinePick.pick}</strong></span>}
                                </div>

                                <div className="flex flex-wrap items-center gap-2">
                                    <button type="button" onClick={() => void saveDraft(card)} disabled={savingId === fixtureId} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800">
                                        {savingId === fixtureId ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Save as draft
                                    </button>
                                    {TIERS.map((entry) => (
                                        <button
                                            key={entry.tier}
                                            type="button"
                                            onClick={() => void publish(card, entry.tier)}
                                            disabled={publishingId === fixtureId}
                                            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold disabled:opacity-50 ${entry.cls}`}
                                        >
                                            {publishingId === fixtureId ? <Loader2 size={13} className="animate-spin" /> : entry.icon} Publish {entry.label}
                                        </button>
                                    ))}
                                    <button type="button" onClick={() => runOne(fixtureId)} disabled={running} className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800">
                                        <RefreshCw size={13} /> Re-run
                                    </button>
                                    <button type="button" onClick={() => void remove(card)} className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:text-rose-400 dark:hover:bg-rose-950/30">
                                        <Trash2 size={13} /> Remove
                                    </button>
                                    {(savedIds[fixtureId] || prediction.id) && (
                                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400"><Check size={12} /> Saved</span>
                                    )}
                                </div>
                            </div>
                        ) : null}
                    </div>
                );
            })}
        </div>
    );
}
