'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, ShieldAlert } from 'lucide-react';

interface AuditEntry {
  id: string;
  created_at: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
  ip_hash: string | null;
}

interface SuspiciousDevice {
  deviceId: string;
  legacy: boolean;
  tokens: number;
  purchases: number;
  requests: number;
  tokensWithoutPurchase: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

function isoLocal(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

async function fetchSecurityData(): Promise<{ audit: AuditEntry[]; devices: SuspiciousDevice[] }> {
  const [auditRes, suspiciousRes] = await Promise.all([
    fetch('/api/admin/security/audit?limit=200'),
    fetch('/api/admin/security/suspicious'),
  ]);
  if (!auditRes.ok || !suspiciousRes.ok) throw new Error('Failed to load security data');
  const auditBody = (await auditRes.json()) as { entries?: AuditEntry[] };
  const suspiciousBody = (await suspiciousRes.json()) as { devices?: SuspiciousDevice[] };
  return { audit: auditBody.entries ?? [], devices: suspiciousBody.devices ?? [] };
}

export default function AdminSecurityPage() {
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [devices, setDevices] = useState<SuspiciousDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [cutoff, setCutoff] = useState(isoLocal(new Date()));
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await fetchSecurityData();
      setAudit(data.audit);
      setDevices(data.devices);
      setError('');
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load security data');
    } finally {
      setLoading(false);
    }
  }, []);

  function refresh(): void {
    setLoading(true);
    setError('');
    void load();
  }

  useEffect(() => {
    let cancelled = false;
    fetchSecurityData()
      .then((data) => {
        if (cancelled) return;
        setAudit(data.audit);
        setDevices(data.devices);
        setError('');
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        setError(loadError instanceof Error ? loadError.message : 'Failed to load security data');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function revokeAfter(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (confirmText !== 'REVOKE') {
      setError('Type REVOKE to confirm');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/admin/security/revoke-after', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cutoff: new Date(cutoff).toISOString() }),
      });
      const body = (await response.json()) as { revoked?: number; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Revoke failed');
      setNotice(`Revoked ${body.revoked ?? 0} active token(s).`);
      setConfirmText('');
      await load();
    } catch (revokeError) {
      setError(revokeError instanceof Error ? revokeError.message : 'Revoke failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6 p-4 md:p-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <ShieldAlert className="text-emerald-400" />
          <div>
            <h1 className="text-xl font-semibold text-white">Security</h1>
            <p className="text-sm text-neutral-400">
              Audit trail, token-creation anomalies and an emergency revoke control.
            </p>
          </div>
        </div>
        <button
          onClick={refresh}
          className="flex items-center gap-2 rounded-lg border border-neutral-700 px-3 py-2 text-sm text-neutral-200 hover:bg-neutral-800"
        >
          <RefreshCw size={16} /> Refresh
        </button>
      </div>

      {error ? (
        <p className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>
      ) : null}
      {notice ? (
        <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
          {notice}
        </p>
      ) : null}

      <section className="rounded-xl border border-red-500/30 bg-red-500/5 p-4">
        <h2 className="mb-1 flex items-center gap-2 font-medium text-red-200">
          <AlertTriangle size={18} /> Revoke all tokens created after
        </h2>
        <p className="mb-3 text-sm text-neutral-400">
          Use during an incident. This deactivates active tokens created after the selected time; it
          does not delete rows or alter purchases.
        </p>
        <form onSubmit={revokeAfter} className="flex flex-wrap items-end gap-3">
          <label className="text-sm text-neutral-300">
            Cutoff (local time)
            <input
              type="datetime-local"
              value={cutoff}
              onChange={(event) => setCutoff(event.target.value)}
              className="mt-1 block rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-white"
            />
          </label>
          <label className="text-sm text-neutral-300">
            Type REVOKE
            <input
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              className="mt-1 block rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-white"
              placeholder="REVOKE"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-red-500 px-4 py-2 font-medium text-white hover:bg-red-400 disabled:opacity-60"
          >
            {busy ? 'Working…' : 'Revoke tokens'}
          </button>
        </form>
      </section>

      <section className="rounded-xl border border-neutral-800 bg-neutral-900 p-4">
        <h2 className="mb-3 font-medium text-white">Suspicious devices (30 days)</h2>
        {loading ? (
          <p className="text-sm text-neutral-400">Loading…</p>
        ) : devices.length === 0 ? (
          <p className="text-sm text-neutral-400">No token activity found.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase text-neutral-500">
                <tr>
                  <th className="py-2">Device</th>
                  <th className="py-2">Legacy</th>
                  <th className="py-2">Tokens</th>
                  <th className="py-2">No purchase</th>
                  <th className="py-2">Purchases</th>
                  <th className="py-2">Requests</th>
                  <th className="py-2">Last seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800 text-neutral-300">
                {devices.map((device) => (
                  <tr key={device.deviceId}>
                    <td className="max-w-[220px] truncate py-2 font-mono text-xs">{device.deviceId}</td>
                    <td className="py-2">
                      {device.legacy ? (
                        <span className="rounded bg-red-500/20 px-2 py-0.5 text-xs text-red-300">legacy</span>
                      ) : (
                        <span className="text-neutral-500">—</span>
                      )}
                    </td>
                    <td className="py-2">{device.tokens}</td>
                    <td className={device.tokensWithoutPurchase > 0 ? 'py-2 text-amber-300' : 'py-2'}>
                      {device.tokensWithoutPurchase}
                    </td>
                    <td className="py-2">{device.purchases}</td>
                    <td className="py-2">{device.requests}</td>
                    <td className="py-2 text-xs text-neutral-400">{device.lastSeen ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-xl border border-neutral-800 bg-neutral-900 p-4">
        <h2 className="mb-3 font-medium text-white">Audit log</h2>
        {loading ? (
          <p className="text-sm text-neutral-400">Loading…</p>
        ) : audit.length === 0 ? (
          <p className="text-sm text-neutral-400">
            No entries yet. The table appears after supabase/security_hardening.sql has been applied.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs uppercase text-neutral-500">
                <tr>
                  <th className="py-2">When</th>
                  <th className="py-2">Actor</th>
                  <th className="py-2">Action</th>
                  <th className="py-2">Target</th>
                  <th className="py-2">Metadata</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800 text-neutral-300">
                {audit.map((entry) => (
                  <tr key={entry.id}>
                    <td className="whitespace-nowrap py-2 text-xs text-neutral-400">{entry.created_at}</td>
                    <td className="py-2">{entry.actor}</td>
                    <td className="py-2 font-mono text-xs">{entry.action}</td>
                    <td className="py-2 font-mono text-xs">
                      {entry.target_type ?? '—'}
                      {entry.target_id ? `:${entry.target_id.slice(0, 8)}` : ''}
                    </td>
                    <td className="max-w-[280px] truncate py-2 font-mono text-xs text-neutral-400">
                      {entry.metadata ? JSON.stringify(entry.metadata) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
