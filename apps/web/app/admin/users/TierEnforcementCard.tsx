'use client';

import { useState } from 'react';
import { Play, RefreshCw, Shield, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';

type SelfTestResult = {
    flagOn: boolean;
    results: Array<{ route: string; scenario: string; pass: boolean; detail: string }>;
    summary?: { pass: number; fail: number };
};

export function TierEnforcementCard() {
    const [loading, setLoading] = useState(false);
    const [data, setData] = useState<SelfTestResult | null>(null);

    const run = async () => {
        setLoading(true);
        try {
            const res = await fetch('/api/admin/tier-enforcement-self-test', { method: 'POST' });
            const json = await res.json();
            if (!res.ok) throw new Error(json?.error || 'Self-test failed');
            setData(json as SelfTestResult);
            const fail = (json.summary?.fail ?? 0);
            if (fail > 0) toast.error(`Self-test: ${fail} failing checks`);
            else toast.success('Self-test passed');
        } catch (e) {
            toast.error(e instanceof Error ? e.message : 'Self-test failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/50 p-4 space-y-4">
            <div className="flex items-start justify-between gap-4">
                <div>
                    <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Tier enforcement</h2>
                    <p className="text-xs text-zinc-500 mt-1">Server-side masking for VIP/Paid prediction content. Flag: <code>ENFORCE_TIER_ACCESS</code> (default false). No prediction text is shown by this test.</p>
                </div>
                <button onClick={() => void run()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 px-3 py-2 text-sm font-medium disabled:opacity-50">
                    {loading ? <RefreshCw size={14} className="animate-spin" /> : <Play size={14} />} Self-test
                </button>
            </div>

            {data && (
                <div className="space-y-2 text-sm">
                    <div className="flex items-center gap-2">
                        {data.flagOn ? <Shield size={16} className="text-emerald-600" /> : <ShieldAlert size={16} className="text-amber-600" />}
                        <span>ENFORCE_TIER_ACCESS is <span className="font-semibold">{data.flagOn ? 'ON' : 'OFF'}</span></span>
                        {data.summary && <span className="text-xs text-zinc-500">(pass {data.summary.pass} / fail {data.summary.fail})</span>}
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                            <thead className="text-zinc-500">
                                <tr><th className="text-left py-1 pr-3">Route</th><th className="text-left py-1 pr-3">Scenario</th><th className="text-left py-1 pr-3">Result</th><th className="text-left py-1">Detail</th></tr>
                            </thead>
                            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                                {data.results.map((r, i) => (
                                    <tr key={i}>
                                        <td className="py-1 pr-3 font-mono">{r.route}</td>
                                        <td className="py-1 pr-3">{r.scenario}</td>
                                        <td className={`py-1 pr-3 font-semibold ${r.pass ? 'text-emerald-600' : 'text-red-600'}`}>{r.pass ? 'PASS' : 'FAIL'}</td>
                                        <td className="py-1 text-zinc-500">{r.detail}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}
        </div>
    );
}
