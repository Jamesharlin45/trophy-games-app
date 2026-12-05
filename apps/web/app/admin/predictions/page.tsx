'use client';

import React, { useEffect, useState, useCallback } from 'react';
import {
    Target, RefreshCw, ChevronDown, ChevronUp, CheckCircle2,
    Pencil, Loader2, Crown, DollarSign, Unlock, Search, X
} from 'lucide-react';
import { toast } from 'sonner';

interface Match {
    _id: string;
    id: string;
    homeTeam: string;
    awayTeam: string;
    league: string;
    leagueLogo?: string;
    homeTeamLogo?: string;
    awayTeamLogo?: string;
    timestamp: string;
    matchDate?: string;
    status: string;
    matchType?: string;
    settledBy?: 'auto' | 'ai' | 'admin';
    settleReason?: string;
    aiPrediction?: {
        prediction: string;
        confidence?: number;
        reasoning: string[];
        suggestedBet?: string;
    };
}

/** Crest with a neutral initial fallback when the image is missing. */
function Crest({ src, name, className }: { src?: string; name: string; className?: string }) {
    if (!src) {
        return (
            <span className={`inline-flex items-center justify-center rounded-full bg-zinc-200 text-zinc-500 font-bold uppercase dark:bg-zinc-700 dark:text-zinc-300 ${className ?? ''}`} title={name}>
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

interface PredictionForm {
    prediction: string;
    suggestedBet: string;
    reasoning: string;
}

const DEFAULT_FORM: PredictionForm = {
    prediction: '',
    suggestedBet: '',
    reasoning: '',
};

const PREDICTION_TEMPLATES = [
    'Home Win', 'Away Win', 'Draw', 'Both Teams to Score', 'Over 2.5 Goals',
    'Under 2.5 Goals', 'Over 1.5 Goals', 'Home Win or Draw', 'Away Win or Draw',
    'Home Team to Score First', 'Clean Sheet - Home', 'Clean Sheet - Away',
];

const MATCH_TYPE_BADGE: Record<string, { label: string; cls: string; icon: React.ReactNode }> = {
    free: { label: 'Free', cls: 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400', icon: <Unlock size={10} /> },
    paid: { label: 'Paid', cls: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400', icon: <DollarSign size={10} /> },
    vip: { label: 'VIP', cls: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400', icon: <Crown size={10} /> },
    unassigned: { label: 'Unassigned', cls: 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-500', icon: null },
};

interface AutoSettleResultView {
    checked: number;
    settled: number;
    won: number;
    lost: number;
    void: number;
    needsReview: number;
    leftPending: Array<{ id: string; reason: string }>;
    apiRequestsUsed: number;
    budgetStopped: string | null;
    dryRun: boolean;
    errors: string[];
}

export default function AdminPredictionsPage() {
    const [matches, setMatches] = useState<Match[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<string | null>(null);
    const [forms, setForms] = useState<Record<string, PredictionForm>>({});
    const [search, setSearch] = useState('');
    const [filterType, setFilterType] = useState<string>('all');
    const [filterHasPrediction, setFilterHasPrediction] = useState<'all' | 'yes' | 'no'>('all');
    const [settleStatus, setSettleStatus] = useState<{ lastRunAt: string | null; lastResult: AutoSettleResultView | null } | null>(null);
    const [settleLoading, setSettleLoading] = useState(false);
    const [settleRunning, setSettleRunning] = useState(false);

    const loadMatches = useCallback(async () => {
        try {
            const res = await fetch('/api/admin/matches');
            const data = await res.json();
            const list: Match[] = Array.isArray(data) ? data : [];
            // Sort: most recent first
            list.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            setMatches(list);
        } catch (e) {
            console.error(e);
            toast.error('Failed to load matches');
        }
        setLoading(false);
    }, []);

    const loadSettleStatus = useCallback(async () => {
        setSettleLoading(true);
        try {
            const res = await fetch('/api/admin/settle');
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Failed to load settle status');
            setSettleStatus({
                lastRunAt: typeof data.lastRunAt === 'string' ? data.lastRunAt : null,
                lastResult: (data.lastResult ?? null) as AutoSettleResultView | null,
            });
        } catch (e) {
            console.error(e);
        }
        setSettleLoading(false);
    }, []);

    const runAutoSettle = useCallback(async () => {
        setSettleRunning(true);
        try {
            const res = await fetch('/api/admin/settle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Auto settle failed');
            toast.success(`Auto settle: ${data.settled ?? 0} settled, ${data.checked ?? 0} checked`);
            await loadSettleStatus();
            await loadMatches();
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Auto settle failed');
        }
        setSettleRunning(false);
    }, [loadMatches, loadSettleStatus]);

    useEffect(() => {
        async function initialize() {
            await Promise.all([loadMatches(), loadSettleStatus()]);
        }
        void initialize();
    }, [loadMatches, loadSettleStatus]);

    const getForm = (match: Match): PredictionForm => {
        if (forms[match._id]) return forms[match._id];
        if (match.aiPrediction) {
            return {
                prediction: match.aiPrediction.prediction || '',
                suggestedBet: match.aiPrediction.suggestedBet || '',
                reasoning: (match.aiPrediction.reasoning || []).join('\n'),
            };
        }
        return DEFAULT_FORM;
    };

    const updateForm = (matchId: string, field: keyof PredictionForm, value: string | number) => {
        setForms(prev => ({
            ...prev,
            [matchId]: { ...getForm(matches.find(m => m._id === matchId)!), [field]: value },
        }));
    };

    const handleSave = async (match: Match) => {
        const form = getForm(match);
        if (!form.prediction.trim()) {
            toast.error('Prediction text is required');
            return;
        }

        setSaving(match._id);
        try {
            const res = await fetch('/api/admin/predictions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    matchId: match.id,
                    aiPrediction: {
                        prediction: form.prediction.trim(),
                        suggestedBet: form.suggestedBet.trim() || undefined,
                        reasoning: form.reasoning.trim()
                            ? form.reasoning.trim().split('\n').map(l => l.trim()).filter(Boolean)
                            : [],
                    },
                }),
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Save failed');

            toast.success(`Prediction saved for ${match.homeTeam} vs ${match.awayTeam}`);
            // Optimistically update local state
            setMatches(prev => prev.map(m =>
                m._id === match._id
                    ? {
                        ...m, aiPrediction: {
                            prediction: form.prediction.trim(),
                            suggestedBet: form.suggestedBet.trim() || undefined,
                            reasoning: form.reasoning.trim()
                                ? form.reasoning.trim().split('\n').map(l => l.trim()).filter(Boolean)
                                : [],
                        }
                    }
                    : m
            ));
            // Clear local form state so it re-reads from match
            setForms(prev => { const n = { ...prev }; delete n[match._id]; return n; });
            setExpanded(null);
        } catch (e) {
            console.error(e);
            toast.error(e instanceof Error ? e.message : 'Failed to save prediction');
        }
        setSaving(null);
    };

    const filtered = matches.filter(m => {
        const q = search.toLowerCase();
        const matchesSearch = !q ||
            m.homeTeam.toLowerCase().includes(q) ||
            m.awayTeam.toLowerCase().includes(q) ||
            m.league.toLowerCase().includes(q);
        const matchesType = filterType === 'all' || m.matchType === filterType;
        const hasPred = !!m.aiPrediction?.prediction;
        const matchesPred =
            filterHasPrediction === 'all' ||
            (filterHasPrediction === 'yes' && hasPred) ||
            (filterHasPrediction === 'no' && !hasPred);
        return matchesSearch && matchesType && matchesPred;
    });

    return (
        <div className="p-4 md:p-6 lg:p-8 space-y-6">
            {/* Header */}
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                <div>
                    <h1 className="text-2xl md:text-3xl font-bold text-zinc-900 dark:text-zinc-50 tracking-tight flex items-center gap-2">
                        <Target size={28} className="text-blue-500" />
                        Predictions
                    </h1>
                    <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
                        Manually add or edit AI predictions for any match.
                    </p>
                </div>
                <button
                    onClick={() => { setLoading(true); void loadMatches(); }}
                    className="flex items-center gap-2 px-3 py-2 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 font-medium rounded-xl transition-colors text-sm"
                >
                    <RefreshCw size={14} />Refresh
                </button>
            </div>

            {/* Stats */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {[
                    { label: 'Total Matches', value: matches.length, color: 'text-zinc-900 dark:text-zinc-50' },
                    { label: 'With Prediction', value: matches.filter(m => !!m.aiPrediction?.prediction).length, color: 'text-blue-600 dark:text-blue-400' },
                    { label: 'Missing Prediction', value: matches.filter(m => !m.aiPrediction?.prediction).length, color: 'text-orange-500' },
                ].map(s => (
                    <div key={s.label} className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4">
                        <p className="text-xs text-zinc-500 dark:text-zinc-400 font-medium">{s.label}</p>
                        <p className={`text-2xl font-bold mt-1 ${s.color}`}>{s.value}</p>
                    </div>
                ))}
            </div>

            {/* Auto settle */}
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">Auto settle</h2>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                            Settles published tips automatically when API-Football reports a final result.
                        </p>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            onClick={() => { void loadSettleStatus(); }}
                            disabled={settleLoading}
                            className="flex items-center gap-2 px-3 py-2 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 font-medium rounded-xl transition-colors text-sm disabled:opacity-50"
                        >
                            <RefreshCw size={14} className={settleLoading ? 'animate-spin' : ''} />Refresh
                        </button>
                        <button
                            onClick={() => { void runAutoSettle(); }}
                            disabled={settleRunning}
                            className="flex items-center gap-2 px-3 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-medium rounded-xl transition-colors text-sm"
                        >
                            {settleRunning ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                            {settleRunning ? 'Running…' : 'Run now'}
                        </button>
                    </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                    {[
                        { label: 'Last run', value: settleStatus?.lastRunAt ? new Date(settleStatus.lastRunAt).toLocaleString() : 'Never' },
                        { label: 'Checked', value: settleStatus?.lastResult?.checked ?? 0 },
                        { label: 'Settled', value: settleStatus?.lastResult?.settled ?? 0 },
                        { label: 'Needs review', value: settleStatus?.lastResult?.needsReview ?? 0 },
                        { label: 'API requests used', value: settleStatus?.lastResult?.apiRequestsUsed ?? 0 },
                        { label: 'Left pending', value: settleStatus?.lastResult?.leftPending?.length ?? 0 },
                    ].map((item) => (
                        <div key={item.label} className="rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3">
                            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-medium">{item.label}</p>
                            <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-50 mt-1 break-words">{String(item.value)}</p>
                        </div>
                    ))}
                </div>

                {settleStatus?.lastResult?.budgetStopped ? (
                    <p className="text-xs text-amber-700 dark:text-amber-400">
                        Budget: {settleStatus.lastResult.budgetStopped}
                    </p>
                ) : null}

                {settleStatus?.lastResult?.leftPending && settleStatus.lastResult.leftPending.length > 0 ? (
                    <div className="space-y-2">
                        <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Left pending (reasons)</p>
                        <div className="max-h-40 overflow-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
                            <table className="w-full text-xs">
                                <thead className="bg-zinc-50 dark:bg-zinc-950 text-zinc-500 dark:text-zinc-400">
                                    <tr>
                                        <th className="text-left font-medium px-3 py-2">Match</th>
                                        <th className="text-left font-medium px-3 py-2">Reason</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {settleStatus.lastResult.leftPending.slice(0, 20).map((item, idx) => (
                                        <tr key={`${item.id}-${idx}`} className="border-t border-zinc-200 dark:border-zinc-800">
                                            <td className="px-3 py-2 text-zinc-800 dark:text-zinc-200 font-mono">{item.id}</td>
                                            <td className="px-3 py-2 text-zinc-600 dark:text-zinc-400">{item.reason}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                ) : (
                    <p className="text-xs text-zinc-500 dark:text-zinc-400">No pending matches reported in the last run.</p>
                )}
            </div>

            {/* Filters */}
            <div className="flex flex-col sm:flex-row gap-3">
                <div className="relative flex-1">
                    <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
                    <input
                        type="text"
                        placeholder="Search matches, teams, leagues…"
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        className="w-full pl-9 pr-9 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-900 dark:text-zinc-50 placeholder:text-zinc-400"
                    />
                    {search && (
                        <button onClick={() => setSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600">
                            <X size={14} />
                        </button>
                    )}
                </div>
                <select
                    value={filterType}
                    onChange={e => setFilterType(e.target.value)}
                    className="px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-700 dark:text-zinc-300"
                >
                    <option value="all">All Types</option>
                    <option value="free">Free</option>
                    <option value="paid">Paid</option>
                    <option value="vip">VIP</option>
                    <option value="unassigned">Unassigned</option>
                </select>
                <select
                    value={filterHasPrediction}
                    onChange={e => setFilterHasPrediction(e.target.value as 'all' | 'yes' | 'no')}
                    className="px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-700 dark:text-zinc-300"
                >
                    <option value="all">All Predictions</option>
                    <option value="yes">Has Prediction</option>
                    <option value="no">Missing Prediction</option>
                </select>
            </div>

            {/* Match List */}
            <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 overflow-hidden divide-y divide-zinc-100 dark:divide-zinc-800">
                {loading ? (
                    <div className="p-12 text-center text-zinc-400 flex items-center justify-center gap-2">
                        <Loader2 size={18} className="animate-spin" />Loading matches…
                    </div>
                ) : filtered.length === 0 ? (
                    <div className="p-12 text-center text-zinc-400">No matches found.</div>
                ) : (
                    filtered.map(match => {
                        const isOpen = expanded === match._id;
                        const form = getForm(match);
                        const hasPred = !!match.aiPrediction?.prediction;
                        const typeBadge = MATCH_TYPE_BADGE[match.matchType || 'unassigned'] || MATCH_TYPE_BADGE.unassigned;
                        const matchDate = match.matchDate || match.timestamp?.split('T')[0] || '—';

                        return (
                            <div key={match._id}>
                                {/* Row */}
                                <div
                                    className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/40 transition-colors"
                                    onClick={() => setExpanded(isOpen ? null : match._id)}
                                >
                                    {/* Status dot */}
                                    <div className={`shrink-0 w-2 h-2 rounded-full ${hasPred ? 'bg-green-500' : 'bg-orange-400'}`} title={hasPred ? 'Has prediction' : 'No prediction'} />

                                    <div className="flex-1 min-w-0">
                                        <div className="font-semibold text-sm text-zinc-900 dark:text-zinc-100 truncate flex items-center gap-1.5">
                                            <Crest src={match.homeTeamLogo} name={match.homeTeam} className="h-5 w-5 shrink-0" />
                                            <span className="truncate">{match.homeTeam}</span>
                                            <span className="text-zinc-400 font-normal">vs</span>
                                            <Crest src={match.awayTeamLogo} name={match.awayTeam} className="h-5 w-5 shrink-0" />
                                            <span className="truncate">{match.awayTeam}</span>
                                        </div>
                                        <div className="text-xs text-zinc-500 mt-0.5 flex items-center gap-2 flex-wrap">
                                            <Crest src={match.leagueLogo} name={match.league} className="h-3.5 w-3.5 rounded-sm" />
                                            <span>{match.league}</span>
                                            <span>·</span>
                                            <span>{matchDate}</span>
                                            {match.status && <span className="text-zinc-400">· {match.status}</span>}
                                            {match.settledBy && (
                                                <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-semibold text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400" title={match.settleReason}>
                                                    settled by {match.settledBy}
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="flex items-center gap-2 shrink-0">
                                        {/* Type badge */}
                                        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${typeBadge.cls}`}>
                                            {typeBadge.icon}{typeBadge.label}
                                        </span>

                                        {/* Prediction chip */}
                                        {hasPred ? (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">
                                                <CheckCircle2 size={10} />
                                                {match.aiPrediction!.prediction.length > 14
                                                    ? match.aiPrediction!.prediction.slice(0, 14) + '…'
                                                    : match.aiPrediction!.prediction}
                                            </span>
                                        ) : (
                                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-orange-100 text-orange-600 dark:bg-orange-900/30 dark:text-orange-400">
                                                <Pencil size={10} />Add
                                            </span>
                                        )}

                                        <span className="text-zinc-400">{isOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</span>
                                    </div>
                                </div>

                                {/* Expanded form */}
                                {isOpen && (
                                    <div className="border-t border-zinc-100 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-800/30 px-4 py-5 space-y-4">
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            {/* Prediction */}
                                            <div className="sm:col-span-2">
                                                <label className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400 mb-1.5">
                                                    Prediction <span className="text-red-500">*</span>
                                                </label>
                                                <div className="flex gap-2">
                                                    <input
                                                        type="text"
                                                        value={form.prediction}
                                                        onChange={e => updateForm(match._id, 'prediction', e.target.value)}
                                                        placeholder="e.g. Home Win, Over 2.5 Goals…"
                                                        className="flex-1 px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-900 dark:text-zinc-50 placeholder:text-zinc-400"
                                                    />
                                                    <select
                                                        value=""
                                                        onChange={e => { if (e.target.value) updateForm(match._id, 'prediction', e.target.value); }}
                                                        className="px-2 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-500 dark:text-zinc-400"
                                                        title="Quick-select a prediction template"
                                                    >
                                                        <option value="">Templates…</option>
                                                        {PREDICTION_TEMPLATES.map(t => (
                                                            <option key={t} value={t}>{t}</option>
                                                        ))}
                                                    </select>
                                                </div>
                                            </div>

                                            {/* Suggested Bet */}
                                            <div>
                                                <label className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400 mb-1.5">
                                                    Suggested Bet <span className="text-zinc-400 font-normal">(optional)</span>
                                                </label>
                                                <input
                                                    type="text"
                                                    value={form.suggestedBet}
                                                    onChange={e => updateForm(match._id, 'suggestedBet', e.target.value)}
                                                    placeholder="e.g. Back Home Win @ 1.85"
                                                    className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-900 dark:text-zinc-50 placeholder:text-zinc-400"
                                                />
                                            </div>

                                            {/* Reasoning */}
                                            <div className="sm:col-span-2">
                                                <label className="block text-xs font-semibold text-zinc-600 dark:text-zinc-400 mb-1.5">
                                                    Reasoning <span className="text-zinc-400 font-normal">(one line per bullet point)</span>
                                                </label>
                                                <textarea
                                                    rows={4}
                                                    value={form.reasoning}
                                                    onChange={e => updateForm(match._id, 'reasoning', e.target.value)}
                                                    placeholder={"Strong home form (W5 in last 5)\nAway team missing key striker\nHistorically scores first at home"}
                                                    className="w-full px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-zinc-900 dark:text-zinc-50 placeholder:text-zinc-400 resize-y"
                                                />
                                            </div>
                                        </div>

                                        <div className="flex items-center justify-between gap-3 pt-1">
                                            <button
                                                onClick={() => setExpanded(null)}
                                                className="px-4 py-2 text-sm text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300 font-medium transition-colors"
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                onClick={() => handleSave(match)}
                                                disabled={saving === match._id}
                                                className="flex items-center gap-2 px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-sm font-semibold rounded-xl transition-colors"
                                            >
                                                {saving === match._id
                                                    ? <><Loader2 size={14} className="animate-spin" />Saving…</>
                                                    : <><CheckCircle2 size={14} />Save Prediction</>
                                                }
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
}
