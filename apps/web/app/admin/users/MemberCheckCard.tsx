'use client';

import { useState } from 'react';
import { Search, ShieldCheck, ShieldAlert, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';

type MemberResult = {
    deviceId: string;
    deviceCode: string;
    legacy: boolean;
    username: string | null;
    email: string | null;
    tier: 'vip' | 'paid';
    vipActive: boolean;
    paidActive: boolean;
    plan: string | null;
    expiry: string | null;
    token: { id: string; last4: string; masked: string; status: string; isActive: boolean; isClaimed: boolean; expiresAt: string | null; revokedAt: string | null } | null;
    purchase: { id: string; status: string; productId: string; expiresAt: string | null; active: boolean } | null;
    request: { id: string; status: string; revokedAt: string | null; issuedTokenLast4: string | null } | null;
    reasons: string[];
};

export function MemberCheckCard() {
    const [q, setQ] = useState('');
    const [loading, setLoading] = useState(false);
    const [results, setResults] = useState<MemberResult[]>([]);
    const [actionLoading, setActionLoading] = useState<string | null>(null);

    const search = async () => {
        const query = q.trim();
        if (!query) return;
        setLoading(true);
        try {
            const res = await fetch(`/api/admin/member-check?q=${encodeURIComponent(query)}`);
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Search failed');
            setResults(Array.isArray(data.results) ? data.results : []);
            if ((data.results ?? []).length === 0) toast.info('No matches found');
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Search failed');
        } finally {
            setLoading(false);
        }
    };

    const runAction = async (payload: { action: 'claim_token' | 'rebind_token' | 'extend_token'; tokenId: string; deviceId?: string; days?: number }, confirmText: string) => {
        if (!window.confirm(confirmText)) return;
        setActionLoading(`${payload.action}:${payload.tokenId}`);
        try {
            const res = await fetch('/api/admin/member-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
            const data = await res.json();
            if (!res.ok) throw new Error(data?.error || 'Action failed');
            toast.success('Done');
            await search();
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Action failed');
        } finally {
            setActionLoading(null);
        }
    };

    return (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4 space-y-4">
            <div>
                <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Member check</h2>
                <p className="text-xs text-zinc-500 mt-1">Search by username, device code (TG-XXXX-XXXX), email, or last 4 characters of a token. Full tokens are never shown.</p>
            </div>
            <div className="flex gap-2">
                <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void search(); }} placeholder="username, TG-XXXX-XXXX, email, or token last 4" className="flex-1 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-transparent px-3 py-2 text-sm" />
                <button onClick={() => void search()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 px-3 py-2 text-sm font-medium disabled:opacity-50">
                    {loading ? <RefreshCw size={14} className="animate-spin" /> : <Search size={14} />} Search
                </button>
            </div>

            {results.length > 0 && (
                <div className="space-y-3">
                    {results.map((r, idx) => (
                        <div key={`${r.deviceId}-${r.tier}-${idx}`} className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 text-sm space-y-2">
                            <div className="flex flex-wrap items-center gap-2 justify-between">
                                <div className="font-medium text-zinc-900 dark:text-zinc-100">
                                    {r.username ?? '(no username)'} <span className="text-zinc-400 font-normal">· {r.deviceCode}</span> {r.legacy && <span className="ml-1 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-700 dark:bg-orange-900/30 dark:text-orange-400">LEGACY</span>}
                                </div>
                                <div className="flex items-center gap-2 text-xs">
                                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full ${r.vipActive ? 'bg-emerald-100 text-emerald-700' : 'bg-zinc-100 text-zinc-600'}`}>{r.vipActive ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />} VIP {r.vipActive ? 'active' : 'inactive'}</span>
                                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full ${r.paidActive ? 'bg-emerald-100 text-emerald-700' : 'bg-zinc-100 text-zinc-600'}`}>{r.paidActive ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />} Paid {r.paidActive ? 'active' : 'inactive'}</span>
                                </div>
                            </div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-1 text-xs text-zinc-600 dark:text-zinc-400">
                                <div><span className="text-zinc-500">Tier checked:</span> {r.tier.toUpperCase()}</div>
                                <div><span className="text-zinc-500">Plan:</span> {r.plan ?? '—'}</div>
                                <div><span className="text-zinc-500">Expiry:</span> {r.expiry ?? '—'}</div>
                                <div><span className="text-zinc-500">Token:</span> {r.token ? `${r.token.masked} (${r.token.status})` : '—'}</div>
                                <div><span className="text-zinc-500">Purchase:</span> {r.purchase ? `${r.purchase.status}${r.purchase.expiresAt ? `, expires ${r.purchase.expiresAt}` : ''}` : 'none'}</div>
                                <div><span className="text-zinc-500">Request:</span> {r.request ? `${r.request.status}${r.request.revokedAt ? ` (revoked ${r.request.revokedAt})` : ''}${r.request.issuedTokenLast4 ? `, token ****-${r.request.issuedTokenLast4}` : ''}` : 'none'}</div>
                            </div>
                            <div className="text-xs text-zinc-500">
                                <span className="font-medium text-zinc-700 dark:text-zinc-300">Reasons:</span> {r.reasons.join(' · ')}
                            </div>
                            {r.token && (
                                <div className="flex flex-wrap gap-2 pt-1">
                                    {!r.token.isClaimed && (
                                        <button disabled={actionLoading !== null} onClick={() => void runAction({ action: 'claim_token', tokenId: r.token!.id }, `Mark token ${r.token!.masked} as claimed?`)} className="px-2 py-1 rounded border text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50">Mark claimed</button>
                                    )}
                                    <button disabled={actionLoading !== null} onClick={() => {
                                        const deviceId = window.prompt('Enter the new device UUID to bind this token to:');
                                        if (!deviceId) return;
                                        void runAction({ action: 'rebind_token', tokenId: r.token!.id, deviceId: deviceId.trim() }, `Re-bind token ${r.token!.masked} to device ${deviceId.trim()}?`);
                                    }} className="px-2 py-1 rounded border text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50">Re-bind device</button>
                                    <button disabled={actionLoading !== null} onClick={() => void runAction({ action: 'extend_token', tokenId: r.token!.id, days: 30 }, `Extend token ${r.token!.masked} by 30 days?`)} className="px-2 py-1 rounded border text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50">Extend +30d</button>
                                    <button disabled={actionLoading !== null} onClick={() => void runAction({ action: 'extend_token', tokenId: r.token!.id, days: 90 }, `Extend token ${r.token!.masked} by 90 days?`)} className="px-2 py-1 rounded border text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50">Extend +90d</button>
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
