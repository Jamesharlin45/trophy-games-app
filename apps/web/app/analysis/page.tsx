'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Brain,
  Calendar,
  CheckCircle2,
  XCircle,
  Loader2,
  Sparkles,
  TrendingUp,
  Shield,
  Crown,
  Star,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  Zap,
  RefreshCw,
} from 'lucide-react';
import { cn } from '@/lib/utils';

interface LogoSet {
  leagueLogo?: string;
  homeTeamLogo?: string;
  awayTeamLogo?: string;
}

interface StoredCandidate {
  pick: string;
  confidence: number;
  risk: 'low' | 'medium' | 'high';
  suggestedBet: string;
  reasoning: string[];
  sources: string[];
  market?: string;
  selection?: string;
  line?: number | null;
  pickReason?: string;
  probability?: number;
  edge?: number | null;
  valueScore?: number | null;
  pickOdds?: number | null;
  source?: 'ai' | 'odds-fallback';
  externalPrediction?: string;
  fitScore?: number;
}

interface MatchRecommendation {
  matchId: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  timestamp: string;
  recommendedType: 'free' | 'paid' | 'vip';
  confidence?: number;
  reasoning: string[];
  suggestedBet: string;
  keyStats: string[];
  riskLevel?: 'low' | 'medium' | 'high';
  risk?: 'low' | 'medium' | 'high';
  sources?: string[];
  pick?: string;
  market?: string;
  selection?: string;
  line?: number | null;
  pickReason?: string;
  probability?: number;
  edge?: number | null;
  valueScore?: number | null;
  pickOdds?: number | null;
  oddsBookmakers?: number | null;
  oddsFetchedAt?: string | null;
  externalPrediction?: string;
  source?: 'ai' | 'odds-fallback';
  forced?: boolean;
  forcedReason?: string;
  fitScore?: number;
  alternatives?: StoredCandidate[];
  leagueLogo?: string;
  homeTeamLogo?: string;
  awayTeamLogo?: string;
}

type Tier = 'free' | 'vip' | 'paid';

interface TierQuotaCount {
  target: number;
  actual: number;
  forced: number;
}

interface TierQuotaReport {
  free: TierQuotaCount;
  vip: TierQuotaCount;
  paid: TierQuotaCount;
  total: TierQuotaCount;
  shortfalls: Array<{ tier: Tier; target: number; actual: number; reason: string }>;
  analysed: number;
  poolSize: number;
}

interface AnalysisConfig {
  quotas: { free: number; vip: number; paid: number; total: number };
  maxMatches: number;
  maxMatchesLimit: number;
}

interface TierSplit {
  free: string[];
  vip: string[];
  paid: string[];
}

interface AnalysisResult {
  _id: string;
  date: string;
  analysisType: 'daily' | 'weekly';
  status: 'pending' | 'verified' | 'approved' | 'rejected';
  freeRecommendations: MatchRecommendation[];
  paidRecommendations: MatchRecommendation[];
  vipRecommendations: MatchRecommendation[];
  verificationNotes?: string[];
  removedMatches?: { matchId: string; reason: string }[];
  confidenceAdjustment?: number;
  generatedAt: string;
  approvedAt?: string;
  approvedBy?: string;
  model: string;
}

interface RunProgress {
  total: number;
  analysed: number;
}

interface NoPickEntry {
  matchId: string;
  reason: string;
}

interface RunReport {
  state: 'running' | 'complete';
  total: number;
  analysed: number;
  errors: string[];
  /** Matches where the analyst/verifier produced no gradeable pick. */
  noPicks: NoPickEntry[];
  /** Candidates excluded because they had already started. */
  excludedStarted: number;
  /** Candidates skipped because they already had stored proposals (no rerun). */
  skipped: number;
  /** DeepSeek API calls made across the run. */
  deepseekCalls: number;
  complete?: { ranked: TierSplit; analysed: number; quota: TierQuotaReport };
}

interface ProposedPick {
  externalId: string;
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  tier: 'vip' | 'paid' | 'free';
  confidence?: number;
  suggestedBet: string;
  market?: string;
  selection?: string;
  line?: number | null;
  pickReason?: string;
}

interface RunAnalysisResponse {
  state: 'running' | 'complete';
  total: number;
  analysed: number;
  errors: string[];
  noPicks?: NoPickEntry[];
  excludedStarted?: number;
  skipped?: number;
  deepseekCalls?: number;
  complete?: { ranked: TierSplit; analysed: number; quota: TierQuotaReport };
  error?: string;
}

interface PublishReportEntry {
  matchId: string;
  tier: 'free' | 'vip' | 'paid';
  status: 'published' | 'skipped' | 'failed';
  reason?: string;
  market?: string;
  selection?: string;
  line?: number | null;
}

interface TierCounts {
  unassigned: number;
  free: number;
  vip: number;
  paid: number;
}

interface AppVisibility {
  free: number;
  vip: number;
  paid: number;
  total: number;
}

interface PublishingCheck {
  date: string;
  analysis?: {
    status: string;
    free: TierQuotaCount;
    vip: TierQuotaCount;
    paid: TierQuotaCount;
    total: TierQuotaCount;
  };
  tiers: TierCounts;
  withPrediction: TierCounts;
  routeCounts: AppVisibility;
  nonMember: AppVisibility;
  member: AppVisibility;
  membership?: { deviceId: string; vip: string; paid: string };
  lastApprove?: {
    status: string;
    approvedAt?: string;
    approvedBy?: string;
    report: PublishReportEntry[];
    errors: PublishReportEntry[];
    resultError?: string;
  };
}

interface ApproveResponse {
  success?: boolean;
  verified?: boolean;
  applied?: number;
  report?: PublishReportEntry[];
  skipped?: PublishReportEntry[];
  errors?: PublishReportEntry[];
  resultError?: string;
  error?: string;
}

class RunApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Clear user-facing messages for DeepSeek API errors (401 invalid key,
 * 402 insufficient balance, timeouts). Never includes the API key. */
function describeApiError(error: RunApiError): string {
  switch (error.status) {
    case 401:
      return 'DeepSeek API key is invalid (401). Check DEEPSEEK_API_KEY.';
    case 402:
      return 'DeepSeek account balance is insufficient (402). Top up your DeepSeek account and try again.';
    case 408:
    case 504:
      return 'DeepSeek request timed out. Please try again.';
    case 429:
      return 'DeepSeek rate limit reached (429). Please wait a moment and try again.';
    default:
      return error.message || `Analysis failed (HTTP ${error.status}).`;
  }
}

function httpSources(urls?: string[]): string[] {
  return (urls ?? []).filter((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  });
}

function sourceHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

interface SettleReport {
  candidates: number;
  fetched: number;
  settled: number;
  won: number;
  lost: number;
  void: number;
  skipped: number;
  errors: string[];
}

const typeConfig = {
  free: { label: 'Free', color: 'bg-blue-500', icon: Star, bgColor: 'bg-blue-50 dark:bg-blue-500/10', borderColor: 'border-blue-200 dark:border-blue-500/20', textColor: 'text-blue-600 dark:text-blue-400' },
  paid: { label: 'Paid', color: 'bg-orange-500', icon: TrendingUp, bgColor: 'bg-orange-50 dark:bg-orange-500/10', borderColor: 'border-orange-200 dark:border-orange-500/20', textColor: 'text-orange-600 dark:text-orange-400' },
  vip: { label: 'VIP', color: 'bg-purple-500', icon: Crown, bgColor: 'bg-purple-50 dark:bg-purple-500/10', borderColor: 'border-purple-200 dark:border-purple-500/20', textColor: 'text-purple-600 dark:text-purple-400' },
};

const riskConfig = {
  low: { color: 'text-green-600 bg-green-50 dark:bg-green-500/10 border-green-200' },
  medium: { color: 'text-yellow-600 bg-yellow-50 dark:bg-yellow-500/10 border-yellow-200' },
  high: { color: 'text-red-600 bg-red-50 dark:bg-red-500/10 border-red-200' },
};

/** Readable market badge for new structured picks; legacy rows return null
 *  and keep showing their free-text pick. */
function marketLabel(market?: string, selection?: string, line?: number | null): string | null {
  if (!market) return null;
  const name = market.replace(/_/g, ' ');
  const side = selection ? selection.replace(/_/g, ' ') : '';
  const lineText = line !== null && line !== undefined ? ` ${line}` : '';
  return `${name}${side ? ` · ${side}` : ''}${lineText}`.trim();
}

interface RecommendationCardProps {
  rec: MatchRecommendation;
  isSelected: boolean;
  onToggle: () => void;
  logos?: LogoSet;
}

/** Crest with a neutral initial fallback when the image is missing. */
function Crest({ src, name, className }: { src?: string; name: string; className?: string }) {
  if (!src) {
    return (
      <span
        className={cn(
          'inline-flex items-center justify-center rounded-full bg-zinc-200 text-zinc-500 font-bold uppercase dark:bg-zinc-700 dark:text-zinc-300',
          className,
        )}
        title={name}
      >
        {name.slice(0, 2)}
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={`${name} crest`}
      title={name}
      className={cn('inline-block bg-contain bg-center bg-no-repeat', className)}
      style={{ backgroundImage: `url("${src.replace(/"/g, '%22')}")` }}
    />
  );
}

function RecommendationCard({ rec, isSelected, onToggle, logos }: RecommendationCardProps) {
  const [expanded, setExpanded] = useState(false);
  const config = typeConfig[rec.recommendedType];
  const riskLevel = rec.risk ?? rec.riskLevel ?? 'medium';
  const RiskIcon = riskLevel === 'low' ? Shield : riskLevel === 'medium' ? AlertTriangle : Zap;

  const homeLogo = rec.homeTeamLogo ?? logos?.homeTeamLogo;
  const awayLogo = rec.awayTeamLogo ?? logos?.awayTeamLogo;
  const leagueLogo = rec.leagueLogo ?? logos?.leagueLogo;

  return (
    <div className={cn(
      "rounded-xl border p-4 transition-all relative",
      config.borderColor,
      isSelected ? "ring-2 ring-indigo-500 ring-offset-2 dark:ring-offset-zinc-900" : "",
      "bg-white dark:bg-zinc-900/50 hover:shadow-md"
    )}>
      {/* Checkbox */}
      <button
        onClick={onToggle}
        className={cn(
          "absolute top-3 right-3 h-5 w-5 rounded border flex items-center justify-center transition-colors",
          isSelected
            ? "bg-indigo-600 border-indigo-600 text-white"
            : "border-zinc-300 dark:border-zinc-600 hover:border-indigo-400"
        )}
      >
        {isSelected && <CheckCircle2 size={12} />}
      </button>

      <div className="flex items-start justify-between gap-3 pr-8">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className={cn("px-2 py-0.5 rounded text-[10px] font-bold text-white", config.color)}>
              {config.label}
            </span>
            <Crest src={leagueLogo} name={rec.league} className="h-4 w-4 rounded-sm" />
            <span className="text-xs text-zinc-400">{rec.league}</span>
          </div>
          <h4 className="text-sm font-bold text-zinc-900 dark:text-zinc-50 truncate flex items-center gap-1.5">
            <Crest src={homeLogo} name={rec.homeTeam} className="h-5 w-5 shrink-0" />
            <span className="truncate">{rec.homeTeam}</span>
            <span className="text-zinc-400 font-normal">vs</span>
            <Crest src={awayLogo} name={rec.awayTeam} className="h-5 w-5 shrink-0" />
            <span className="truncate">{rec.awayTeam}</span>
          </h4>
          <p className="text-xs text-zinc-500 mt-0.5">
            {new Date(rec.timestamp).toLocaleString()}
          </p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className={cn(
            "px-2 py-0.5 rounded text-[10px] font-medium border",
            riskConfig[riskLevel].color
          )}>
            <RiskIcon size={10} className="inline mr-1" />
            {riskLevel}
          </span>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2 flex-wrap">
        <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 px-2 py-1 rounded">
          {rec.pick ?? rec.suggestedBet}
        </span>
        {marketLabel(rec.market, rec.selection, rec.line) && (
          <span className="text-[10px] font-semibold uppercase tracking-wide text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/20 px-2 py-1 rounded">
            {marketLabel(rec.market, rec.selection, rec.line)}
          </span>
        )}
        <button
          onClick={() => setExpanded(!expanded)}
          className="text-xs text-zinc-400 hover:text-zinc-600 flex items-center gap-1"
        >
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {expanded ? 'Less' : 'Details'}
        </button>
      </div>

      {expanded && (
        <div className="mt-3 space-y-2 pt-3 border-t border-zinc-100 dark:border-zinc-800">
          {rec.pickReason && (
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1">Why this pick</p>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">{rec.pickReason}</p>
            </div>
          )}
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1">Reasoning</p>
            <ul className="space-y-1">
              {rec.reasoning.map((r, i) => (
                <li key={i} className="text-xs text-zinc-600 dark:text-zinc-400 flex items-start gap-2">
                  <CheckCircle2 size={12} className="text-brand-green shrink-0 mt-0.5" />
                  {r}
                </li>
              ))}
            </ul>
          </div>
          {(rec.keyStats ?? []).length > 0 && (
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1">Key Stats</p>
              <div className="flex flex-wrap gap-1.5">
                {(rec.keyStats ?? []).map((s, i) => (
                  <span key={i} className="text-[10px] bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 px-2 py-0.5 rounded">
                    {s}
                  </span>
                ))}
              </div>
            </div>
          )}
          {httpSources(rec.sources).length > 0 && (
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 mb-1">Sources</p>
              <div className="flex flex-wrap gap-1.5">
                {httpSources(rec.sources).map((url, i) => (
                  <a
                    key={i}
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[10px] text-indigo-500 hover:underline"
                  >
                    {sourceHost(url)}
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface RunStatProps {
  label: string;
  value: string | number;
}

function RunStat({ label, value }: RunStatProps) {
  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 text-center">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">{label}</p>
      <p className="text-lg font-bold text-zinc-900 dark:text-zinc-50">{value}</p>
    </div>
  );
}

export default function AnalysisPage() {
  const [selectedDate, setSelectedDate] = useState(new Date().toISOString().split('T')[0]);
  const [analysisType, setAnalysisType] = useState<'daily' | 'weekly'>('daily');
  const [matchesToAnalyse, setMatchesToAnalyse] = useState(10);
  const [analysisConfig, setAnalysisConfig] = useState<AnalysisConfig>({
    quotas: { free: 3, vip: 3, paid: 4, total: 10 },
    maxMatches: 10,
    maxMatchesLimit: 30,
  });
  const [adjusting, setAdjusting] = useState<string | null>(null);
  const [minOdds, setMinOdds] = useState('');
  const [maxOdds, setMaxOdds] = useState('');
  const [positiveEdgeOnly, setPositiveEdgeOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [approving, setApproving] = useState(false);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [history, setHistory] = useState<AnalysisResult[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'free' | 'paid' | 'vip'>('free');
  const [selectedMatches, setSelectedMatches] = useState<Set<string>>(new Set());
  const [runReport, setRunReport] = useState<RunReport | null>(null);
  const [runProgress, setRunProgress] = useState<RunProgress | null>(null);
  const [runErrors, setRunErrors] = useState<string[]>([]);
  const [rerun, setRerun] = useState(false);
  const [proposedPicks, setProposedPicks] = useState<ProposedPick[]>([]);
  const [publishing, setPublishing] = useState(false);
  const [settling, setSettling] = useState(false);
  const [settleReport, setSettleReport] = useState<SettleReport | null>(null);
  const [checkDate, setCheckDate] = useState(new Date().toISOString().split('T')[0]);
  const [publishCheck, setPublishCheck] = useState<PublishingCheck | null>(null);
  const [checkLoading, setCheckLoading] = useState(false);
  const [republishing, setRepublishing] = useState(false);
  const [logosByMatch, setLogosByMatch] = useState<Record<string, LogoSet>>({});

  // Crests are resolved from the stored matches (the analysis payload only
  // carries names). Keyed by both the external id and the row id so either
  // shape from the recommendation matches.
  const fetchLogos = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/matches');
      if (!res.ok) return;
      const data = (await res.json()) as Array<{
        id?: string;
        _id?: string;
        homeTeamLogo?: string;
        awayTeamLogo?: string;
        leagueLogo?: string;
      }>;
      if (!Array.isArray(data)) return;
      const map: Record<string, LogoSet> = {};
      for (const match of data) {
        const logos: LogoSet = {
          homeTeamLogo: match.homeTeamLogo,
          awayTeamLogo: match.awayTeamLogo,
          leagueLogo: match.leagueLogo,
        };
        if (match.id) map[match.id] = logos;
        if (match._id) map[match._id] = logos;
      }
      setLogosByMatch(map);
    } catch (e) {
      console.error('Failed to fetch match logos:', e);
    }
  }, []);

  const fetchPublishingCheck = useCallback(async (date: string) => {
    setCheckLoading(true);
    try {
      const res = await fetch(`/api/analysis/publish-check?date=${encodeURIComponent(date)}`);
      const data = await res.json() as PublishingCheck & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Publishing check failed');
      setPublishCheck(data);
    } catch (e) {
      setPublishCheck(null);
      console.error('Failed to fetch publishing check:', e);
    } finally {
      setCheckLoading(false);
    }
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/analysis/history');
      const data = await res.json();
      if (Array.isArray(data)) setHistory(data);
    } catch (e) {
      console.error('Failed to fetch history:', e);
    }
  }, []);

  const fetchResultForDate = useCallback(async () => {
    try {
      const res = await fetch(`/api/analysis?date=${selectedDate}`);
      const data = await res.json() as AnalysisResult & { config?: AnalysisConfig };
      const config = data?.config;
      if (config) {
        setAnalysisConfig(config);
        setMatchesToAnalyse((current) => Math.min(config.maxMatchesLimit, Math.max(config.quotas.total, current)));
      }
      if (data && data._id) {
        setResult(data);
      } else {
        setResult(null);
      }
    } catch (e) {
      console.error('Failed to fetch result:', e);
    }
  }, [selectedDate]);

  useEffect(() => {
    async function initialize() {
      await fetchHistory();
      await fetchLogos();
    }
    void initialize();
  }, [fetchHistory, fetchLogos]);

  useEffect(() => {
    async function initialize() {
      await fetchResultForDate();
    }
    void initialize();
  }, [fetchResultForDate]);

  useEffect(() => {
    async function initialize() {
      await fetchPublishingCheck(checkDate);
    }
    void initialize();
  }, [checkDate, fetchPublishingCheck]);

  const runAnalysis = async () => {
    setLoading(true);
    setError(null);
    setSuccess(null);
    setResult(null);
    setRunReport(null);
    setRunProgress(null);
    setRunErrors([]);
    setProposedPicks([]);

    const progress: RunProgress = { total: 0, analysed: 0 };
    let callsMade = 0;
    let excludedStarted = 0;
    let skipped = 0;
    const noPicks = new Map<string, string>();

    try {
      // The endpoint processes at most CHUNK_SIZE matches per request; call
      // it repeatedly and show progress ("Analysing X/Y") until complete.
      for (let attempt = 0; attempt < 30; attempt += 1) {
        const res = await fetch('/api/analysis/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: selectedDate,
            analysisType,
            rerun,
            maxMatches: matchesToAnalyse,
            ...(minOdds.trim() !== '' ? { minOdds: Number(minOdds) } : {}),
            ...(maxOdds.trim() !== '' ? { maxOdds: Number(maxOdds) } : {}),
            positiveEdgeOnly,
          }),
        });

        const data = (await res.json()) as RunAnalysisResponse;
        if (!res.ok) throw new RunApiError(res.status, data.error || 'Analysis failed');

        progress.total = Math.max(progress.total, data.total ?? 0);
        progress.analysed = data.analysed ?? progress.analysed;
        callsMade += data.deepseekCalls ?? 0;
        excludedStarted = Math.max(excludedStarted, data.excludedStarted ?? 0);
        skipped = data.skipped ?? skipped;
        for (const entry of data.noPicks ?? []) noPicks.set(entry.matchId, entry.reason);
        setRunProgress(progress);
        setRunErrors(data.errors ?? []);

        if (data.state === 'complete') {
          setRunReport({
            state: 'complete',
            total: progress.total,
            analysed: progress.analysed,
            errors: data.errors ?? [],
            noPicks: [...noPicks].map(([matchId, reason]) => ({ matchId, reason })),
            excludedStarted,
            skipped,
            deepseekCalls: callsMade,
            complete: data.complete,
          });
          break;
        }

        await new Promise((r) => setTimeout(r, 1200));
      }

      const split = result
        ? `Free: ${result.freeRecommendations.length}, VIP: ${result.vipRecommendations.length}, Paid: ${result.paidRecommendations.length}`
        : `analysed ${progress.analysed} matches`;
      setSuccess(`Done — ${split}. Review the proposed split below and approve manually (nothing is published automatically).`);
      await fetchResultForDate();
      await fetchHistory();
      await fetchLogos();
    } catch (e) {
      setError(e instanceof RunApiError ? describeApiError(e) : e instanceof Error ? e.message : 'Failed to run analysis');
    } finally {
      setLoading(false);
    }
  };

  const settleResults = async () => {
    setSettling(true);
    setError(null);
    setSuccess(null);
    setSettleReport(null);

    try {
      const res = await fetch('/api/admin/settle', { method: 'POST' });
      const data = await res.json() as Partial<SettleReport> & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Settlement failed');

      const report: SettleReport = {
        candidates: data.candidates ?? 0,
        fetched: data.fetched ?? 0,
        settled: data.settled ?? 0,
        won: data.won ?? 0,
        lost: data.lost ?? 0,
        void: data.void ?? 0,
        skipped: data.skipped ?? 0,
        errors: Array.isArray(data.errors) ? data.errors : [],
      };
      setSettleReport(report);
      setSuccess(`Settled ${report.settled} picks — Won: ${report.won}, Lost: ${report.lost}, Void: ${report.void}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to settle results');
    } finally {
      setSettling(false);
    }
  };

  const publishAll = async () => {
    setPublishing(true);
    setError(null);

    try {
      const res = await fetch('/api/analysis/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ picks: proposedPicks.map((p) => ({ externalId: p.externalId, tier: p.tier })) }),
      });

      const data = await res.json() as { applied?: number; error?: string };
      if (!res.ok) throw new Error(data.error || 'Publish failed');

      setSuccess(`Published ${data.applied ?? 0} picks!`);
      setProposedPicks([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to publish picks');
    } finally {
      setPublishing(false);
    }
  };

  const approveAll = async () => {
    if (!result) return;
    setApproving(true);
    setError(null);

    try {
      const res = await fetch('/api/analysis/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resultId: result._id,
          approveFree: true,
          approvePaid: true,
          approveVip: true,
        }),
      });

      const data = await res.json() as ApproveResponse;
      const failedCount = data.errors?.length ?? 0;
      if (!res.ok || data.success === false) {
        const detail = data.resultError ?? data.error ?? (failedCount > 0 ? `${failedCount} match update(s) failed` : 'Approval failed');
        throw new Error(detail);
      }
      if (data.verified === false) {
        throw new Error('Approval did not verify every match update — refresh the publishing check before relying on this split.');
      }

      const skippedCount = data.skipped?.length ?? 0;
      setSuccess(`Approved! ${data.applied ?? 0} matches published.${skippedCount > 0 ? ` Skipped ${skippedCount} (already kicked off or have results).` : ''}`);
      setSelectedMatches(new Set());
      await fetchResultForDate();
      await fetchPublishingCheck(result.date);
      await fetchLogos();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to approve');
      await fetchPublishingCheck(result.date);
    } finally {
      setApproving(false);
    }
  };

  const applySelected = async () => {
    if (!result || selectedMatches.size === 0) return;
    setApproving(true);
    setError(null);

    try {
      const res = await fetch('/api/analysis/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resultId: result._id,
          selectedMatchIds: Array.from(selectedMatches),
        }),
      });

      const data = await res.json() as ApproveResponse;
      const failedCount = data.errors?.length ?? 0;
      if (!res.ok || data.success === false) {
        const detail = data.resultError ?? data.error ?? (failedCount > 0 ? `${failedCount} match update(s) failed` : 'Approval failed');
        throw new Error(detail);
      }
      if (data.verified === false) {
        throw new Error('Approval did not verify every match update — refresh the publishing check before relying on this split.');
      }

      const skippedCount = data.skipped?.length ?? 0;
      setSuccess(`Approved! ${data.applied ?? 0} selected matches published.${skippedCount > 0 ? ` Skipped ${skippedCount} (already kicked off or have results).` : ''}`);
      setSelectedMatches(new Set());
      await fetchResultForDate();
      await fetchPublishingCheck(result.date);
      await fetchLogos();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to approve');
      await fetchPublishingCheck(result.date);
    } finally {
      setApproving(false);
    }
  };

  const adjustPick = async (matchId: string, action: 'move' | 'replace', targetTier?: Tier) => {
    if (!result) return;
    setAdjusting(`${matchId}:${action}`);
    setError(null);
    try {
      const res = await fetch('/api/analysis/adjust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resultId: result._id,
          matchId,
          action,
          ...(targetTier ? { targetTier } : {}),
        }),
      });
      const data = await res.json() as {
        error?: string;
        free?: MatchRecommendation[];
        vip?: MatchRecommendation[];
        paid?: MatchRecommendation[];
      };
      if (!res.ok) throw new Error(data.error || 'Adjust failed');
      setResult((prev) => prev ? {
        ...prev,
        freeRecommendations: data.free ?? prev.freeRecommendations,
        vipRecommendations: data.vip ?? prev.vipRecommendations,
        paidRecommendations: data.paid ?? prev.paidRecommendations,
      } : prev);
      setSuccess(action === 'move'
        ? `Moved ${matchId} to ${targetTier}.`
        : `Replaced ${matchId} with its next-best candidate.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to adjust pick');
    } finally {
      setAdjusting(null);
    }
  };

  const republishApproved = async () => {
    setRepublishing(true);
    setError(null);
    try {
      const res = await fetch('/api/analysis/republish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: checkDate }),
      });
      const data = await res.json() as ApproveResponse & { applied?: number };
      if (!res.ok || data.success === false) {
        const failed = data.errors?.length ?? 0;
        throw new Error(data.resultError ?? data.error ?? (failed > 0 ? `${failed} match update(s) failed` : 'Re-publish failed'));
      }
      setSuccess(`Re-publish complete: ${data.applied ?? 0} match(es) restored, everything else already up to date.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to re-publish');
    } finally {
      await fetchPublishingCheck(checkDate);
      setRepublishing(false);
    }
  };

  const toggleMatch = (matchId: string) => {
    setSelectedMatches(prev => {
      const next = new Set(prev);
      if (next.has(matchId)) next.delete(matchId);
      else next.add(matchId);
      return next;
    });
  };

  const selectAllInTab = () => {
    const ids = new Set(currentRecs.map(r => r.matchId));
    setSelectedMatches(prev => {
      const next = new Set(prev);
      ids.forEach(id => next.add(id));
      return next;
    });
  };

  const deselectAllInTab = () => {
    const ids = new Set(currentRecs.map(r => r.matchId));
    setSelectedMatches(prev => {
      const next = new Set(prev);
      ids.forEach(id => next.delete(id));
      return next;
    });
  };

  const currentRecs = result
    ? activeTab === 'free'
      ? result.freeRecommendations
      : activeTab === 'paid'
        ? result.paidRecommendations
        : result.vipRecommendations
    : [];

  return (
    <div className="p-8 space-y-8 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-indigo-600 to-purple-600 flex items-center justify-center">
              <Brain size={20} className="text-white" />
            </div>
            <div>
              <h1 className="text-3xl font-bold text-zinc-900 dark:text-zinc-50 tracking-tight">AI Match Analysis</h1>
              <p className="text-zinc-500 dark:text-zinc-400 text-sm">DeepSeek-powered betting recommendations with verification</p>
            </div>
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 space-y-6">
        <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-end">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Analysis Date</label>
            <div className="relative">
              <Calendar className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" size={16} />
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="pl-9 pr-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100 text-sm w-44"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Analysis Type</label>
            <div className="flex gap-2">
              {(['daily', 'weekly'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setAnalysisType(t)}
                  className={cn(
                    "px-4 py-2.5 rounded-xl text-sm font-semibold transition-all capitalize",
                    analysisType === t
                      ? "bg-indigo-600 text-white shadow-lg shadow-indigo-500/20"
                      : "bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                  )}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Matches to analyse</label>
            <input
              type="number"
              min={analysisConfig.quotas.total}
              max={analysisConfig.maxMatchesLimit}
              step={1}
              value={matchesToAnalyse}
              onChange={(e) => {
                const n = e.target.valueAsNumber;
                setMatchesToAnalyse(Number.isFinite(n)
                  ? Math.min(analysisConfig.maxMatchesLimit, Math.max(analysisConfig.quotas.total, Math.floor(n)))
                  : analysisConfig.maxMatches);
              }}
              className="w-28 px-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100 text-sm"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Min odds</label>
            <input
              type="number"
              min={1}
              step={0.01}
              value={minOdds}
              onChange={(e) => setMinOdds(e.target.value)}
              placeholder="e.g. 1.50"
              className="w-28 px-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100 text-sm"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Max odds</label>
            <input
              type="number"
              min={1}
              step={0.01}
              value={maxOdds}
              onChange={(e) => setMaxOdds(e.target.value)}
              placeholder="e.g. 3.00"
              className="w-28 px-3 py-2.5 rounded-xl border border-zinc-200 bg-zinc-50 focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100 text-sm"
            />
          </div>

          <label className="flex items-center gap-2 pb-2 text-sm text-zinc-600 dark:text-zinc-300 select-none">
            <input
              type="checkbox"
              checked={positiveEdgeOnly}
              onChange={(e) => setPositiveEdgeOnly(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 text-indigo-600 focus:ring-indigo-500"
            />
            Only positive edge
          </label>

          <button
            onClick={runAnalysis}
            disabled={loading}
            className="flex items-center gap-2 px-6 py-2.5 bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-700 hover:to-purple-700 text-white font-bold rounded-xl transition-all shadow-lg shadow-indigo-500/20 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? (
              <>
                <Loader2 size={18} className="animate-spin" />
                Analyzing...
              </>
            ) : (
              <>
                <Sparkles size={18} />
                Run Analysis
              </>
            )}
          </button>

          <label className="flex items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={rerun}
              onChange={(e) => setRerun(e.target.checked)}
              className="w-4 h-4 accent-indigo-600"
            />
            Re-run (include already-analysed matches)
          </label>

          <button
            onClick={settleResults}
            disabled={settling}
            className="flex items-center gap-2 px-6 py-2.5 bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-white text-white dark:text-zinc-900 font-bold rounded-xl transition-all shadow-lg disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {settling ? (
              <>
                <Loader2 size={18} className="animate-spin" />
                Settling...
              </>
            ) : (
              <>
                <RefreshCw size={18} />
                Settle results now
              </>
            )}
          </button>
        </div>

        {error && (
          <div className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 px-4 py-3 text-sm text-red-600 dark:text-red-400 flex items-center gap-2">
            <AlertTriangle size={16} />
            {error}
          </div>
        )}

        {success && (
          <div className="rounded-xl bg-green-50 dark:bg-green-500/10 border border-green-200 dark:border-green-500/20 px-4 py-3 text-sm text-green-600 dark:text-green-400 flex items-center gap-2">
            <CheckCircle2 size={16} />
            {success}
          </div>
        )}
      </div>

      {/* Publishing check */}
      <div className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 space-y-5">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-zinc-900 dark:text-zinc-50 flex items-center gap-2">
              <Shield size={18} /> Publishing check
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
              What the app API would serve for a date, using the same queries as the mobile screens.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Date</label>
            <input
              type="date"
              value={checkDate}
              onChange={(e) => setCheckDate(e.target.value)}
              className="px-3 py-2 rounded-xl border border-zinc-200 bg-zinc-50 focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-zinc-800 dark:border-zinc-700 dark:text-zinc-100 text-sm"
            />
            <button
              onClick={() => fetchPublishingCheck(checkDate)}
              disabled={checkLoading}
              className="px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-sm font-semibold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              {checkLoading ? 'Checking...' : 'Refresh'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {(['unassigned', 'free', 'vip', 'paid'] as const).map((tier) => (
            <div key={tier} className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 capitalize">{tier}</p>
              <p className="text-lg font-bold text-zinc-900 dark:text-zinc-50">{publishCheck?.tiers[tier] ?? 0}</p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {publishCheck?.withPrediction[tier] ?? 0} with ai_prediction
              </p>
            </div>
          ))}
        </div>

        {publishCheck?.analysis && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 space-y-1">
            <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
              Analysis split ({publishCheck.analysis.status}): Free {publishCheck.analysis.free.actual}/{publishCheck.analysis.free.target} · VIP {publishCheck.analysis.vip.actual}/{publishCheck.analysis.vip.target} · Paid {publishCheck.analysis.paid.actual}/{publishCheck.analysis.paid.target}
              {publishCheck.analysis.total.forced > 0 ? ` · ${publishCheck.analysis.total.forced} forced` : ''}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              These are the stored picks Approve will publish; the tier counts below are the rows already tagged in matches.
            </p>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/50 p-3">
            <p className="font-semibold text-zinc-800 dark:text-zinc-100">
              App route (by-type-and-date): {publishCheck?.routeCounts.total ?? 0}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              free {publishCheck?.routeCounts.free ?? 0} · vip {publishCheck?.routeCounts.vip ?? 0} · paid {publishCheck?.routeCounts.paid ?? 0}
            </p>
          </div>
          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/50 p-3">
            <p className="font-semibold text-zinc-800 dark:text-zinc-100">
              Non-member sees: {publishCheck?.nonMember.total ?? 0}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">free {publishCheck?.nonMember.free ?? 0} · vip 0 · paid 0</p>
          </div>
          <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/50 p-3">
            <p className="font-semibold text-zinc-800 dark:text-zinc-100">
              Member sees: {publishCheck?.member.total ?? 0}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              free {publishCheck?.member.free ?? 0} · vip {publishCheck?.member.vip ?? 0} · paid {publishCheck?.member.paid ?? 0}
            </p>
          </div>
        </div>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          The match routes are public by tier and take no device id. VIP/Premium visibility is gated in the app by
          membership status{publishCheck?.membership
            ? ` (vip: ${publishCheck.membership.vip}, paid: ${publishCheck.membership.paid})`
            : ''}.
        </p>

        {publishCheck?.lastApprove && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 space-y-2">
            <p className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
              Last approve: <span className="capitalize">{publishCheck.lastApprove.status}</span> ·{' '}
              {publishCheck.lastApprove.report.filter((entry) => entry.status === 'published').length} published ·{' '}
              {publishCheck.lastApprove.errors.length} error(s)
              {publishCheck.lastApprove.approvedAt
                ? ` · ${new Date(publishCheck.lastApprove.approvedAt).toLocaleString()}`
                : ''}
            </p>
            {publishCheck.lastApprove.resultError && (
              <p className="text-xs text-red-600 dark:text-red-400">{publishCheck.lastApprove.resultError}</p>
            )}
            {publishCheck.lastApprove.errors.length > 0 && (
              <ul className="text-xs text-red-600 dark:text-red-400 space-y-1">
                {publishCheck.lastApprove.errors.map((entry, index) => (
                  <li key={`${entry.matchId}-${index}`}>
                    {entry.matchId} ({entry.tier}): {entry.reason ?? 'failed'}
                  </li>
                ))}
              </ul>
            )}
            {publishCheck.lastApprove.report.length > 0 && (
              <ul className="text-xs text-zinc-600 dark:text-zinc-400 space-y-1">
                {publishCheck.lastApprove.report.map((entry, index) => {
                  const label = marketLabel(entry.market, entry.selection, entry.line);
                  return (
                    <li key={`${entry.matchId}-report-${index}`}>
                      {entry.matchId} ({entry.tier}) · {entry.status}
                      {label ? ` · ${label}` : ''}
                      {entry.reason ? ` — ${entry.reason}` : ''}
                    </li>
                  );
                })}
              </ul>
            )}
            {publishCheck.lastApprove.report.length === 0 && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400">No per-match report stored for this date yet.</p>
            )}
          </div>
        )}

        <button
          onClick={republishApproved}
          disabled={republishing}
          className="flex items-center gap-2 px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all disabled:opacity-50"
        >
          {republishing ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
          Re-publish approved results
        </button>
      </div>

      {/* Run Progress */}
      {runProgress && runProgress.total > 0 && (loading || runReport) && (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 flex items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400">
          <Loader2 className="animate-spin" size={16} />
          {loading ? `Analysing ${runProgress.analysed}/${runProgress.total}` : `Analysed ${runProgress.analysed}/${runProgress.total}`}
          {runReport?.state === 'complete' ? ' — complete' : ''}
        </div>
      )}

      {/* Run Report */}
      {runReport && (
        <div className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 space-y-4">
          <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-50">Run Report</h3>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <RunStat label="Total candidates" value={runReport.total} />
            <RunStat label="Analysed" value={runReport.analysed} />
            <RunStat label="No pick" value={runReport.noPicks.length} />
            <RunStat label="DeepSeek calls" value={runReport.deepseekCalls} />
            <RunStat label="Skipped" value={runReport.skipped} />
            {runReport.complete && (
              <>
                <RunStat label="Excluded (started)" value={runReport.excludedStarted} />
                <RunStat label="Free" value={`${runReport.complete.quota.free.actual}/${runReport.complete.quota.free.target}`} />
                <RunStat label="VIP" value={`${runReport.complete.quota.vip.actual}/${runReport.complete.quota.vip.target}`} />
                <RunStat label="Paid" value={`${runReport.complete.quota.paid.actual}/${runReport.complete.quota.paid.target}`} />
                <RunStat label="Forced picks" value={runReport.complete.quota.total.forced} />
                <RunStat label="Pool size" value={runReport.complete.quota.poolSize} />
              </>
            )}
          </div>
          {runReport.complete && runReport.complete.quota.total.forced > 0 && (
            <div className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 px-4 py-3 text-sm text-amber-700 dark:text-amber-400 flex items-start gap-2">
              <AlertTriangle size={16} className="shrink-0 mt-0.5" />
              <span>
                {runReport.complete.quota.total.forced} pick(s) were forced to fill a quota because no candidate met that tier&apos;s preferred thresholds.
                They are honest picks with their real probability, risk and odds.
              </span>
            </div>
          )}
          {runReport.complete && runReport.complete.quota.shortfalls.length > 0 && (
            <ul className="space-y-1">
              {runReport.complete.quota.shortfalls.map((entry) => (
                <li key={entry.tier} className="text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                  <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                  <span><span className="font-semibold capitalize">{entry.tier}</span> short ({entry.actual}/{entry.target}): {entry.reason}</span>
                </li>
              ))}
            </ul>
          )}
          {runReport.noPicks.length > 0 && (
            <ul className="space-y-1">
              {runReport.noPicks.map((entry) => (
                <li key={entry.matchId} className="text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                  <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                  {entry.matchId}: {entry.reason}
                </li>
              ))}
            </ul>
          )}
          {runReport.errors.length > 0 && (
            <ul className="space-y-1">
              {runReport.errors.map((error, i) => (
                <li key={i} className="text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
                  <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                  {error}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Proposed Split (Free / VIP / Paid) */}
      {result &&
        result.status === 'verified' &&
        (result.freeRecommendations.length + result.vipRecommendations.length + result.paidRecommendations.length) > 0 && (
          <div className="space-y-4">
            <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-50">Proposed Split</h3>
            {(['free', 'vip', 'paid'] as const).map((tier) => {
              const recs = result[`${tier}Recommendations`];
              const target = analysisConfig.quotas[tier];
              const forced = recs.filter((rec) => rec.forced === true).length;
              const cfg = typeConfig[tier];
              return (
                <div key={tier} className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-5 space-y-3">
                  <h4 className="flex items-center gap-2 text-base font-bold text-zinc-900 dark:text-zinc-50">
                    <cfg.icon size={18} className={cfg.textColor} />
                    {cfg.label} ({recs.length}/{target})
                    {forced > 0 && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-amber-100 text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20">
                        {forced} forced
                      </span>
                    )}
                  </h4>
                  {forced > 0 && (
                    <p className="text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                      <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                      This quota was filled with {forced} forced pick(s) that missed the tier&apos;s preferred thresholds. They keep their real probability and odds.
                    </p>
                  )}
                  <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
                    {recs.map((rec) => (
                      <div
                        key={rec.matchId}
                        className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 bg-white dark:bg-zinc-900/50"
                      >
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">{rec.pick ?? rec.suggestedBet}</span>
                          <div className="flex items-center gap-1">
                            {rec.source === 'odds-fallback' && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-sky-100 text-sky-700 border border-sky-200 dark:bg-sky-500/10 dark:text-sky-400 dark:border-sky-500/20">
                                odds fallback
                              </span>
                            )}
                            {rec.forced && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-amber-100 text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20">
                                forced
                              </span>
                            )}
                            <span className={cn(
                              "px-2 py-0.5 rounded text-[10px] font-medium border",
                              riskConfig[rec.risk ?? rec.riskLevel ?? 'medium'].color
                            )}>
                              {rec.risk ?? rec.riskLevel ?? 'medium'}
                            </span>
                          </div>
                        </div>
                        <h5 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">{rec.homeTeam} vs {rec.awayTeam}</h5>
                        <p className="text-xs text-zinc-400 mt-0.5">{rec.league} · {new Date(rec.timestamp).toLocaleString()}</p>
                        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                          <span><span className="font-semibold text-zinc-500">Market:</span> {marketLabel(rec.market, rec.selection, rec.line) ?? rec.market ?? '—'}</span>
                          <span><span className="font-semibold text-zinc-500">Prob:</span> {(rec.probability ?? rec.confidence ?? 0)}%</span>
                          <span><span className="font-semibold text-zinc-500">Odds:</span> {typeof rec.pickOdds === 'number'
                            ? `${rec.pickOdds.toFixed(2)}${typeof rec.oddsBookmakers === 'number' && rec.oddsBookmakers > 0 ? ` · ${rec.oddsBookmakers} bookmaker${rec.oddsBookmakers === 1 ? '' : 's'}` : ''}${rec.oddsFetchedAt ? ` · fetched ${new Date(rec.oddsFetchedAt).toLocaleString()}` : ''}`
                            : 'odds not available'}</span>
                          <span><span className="font-semibold text-zinc-500">Edge:</span> {typeof rec.edge === 'number' ? `${rec.edge > 0 ? '+' : ''}${rec.edge.toFixed(1)}pp` : '—'}</span>
                        </div>
                        {rec.externalPrediction && (
                          <p className="mt-1 text-[11px] text-sky-700 dark:text-sky-400"><span className="font-semibold">External data:</span> {rec.externalPrediction}</p>
                        )}
                        {rec.forced && rec.forcedReason && (
                          <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400"><span className="font-semibold">Forced:</span> {rec.forcedReason}</p>
                        )}
                        {result.status === 'verified' && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {(['free', 'vip', 'paid'] as const).filter((other) => other !== tier).map((other) => (
                              <button
                                key={other}
                                onClick={() => adjustPick(rec.matchId, 'move', other)}
                                disabled={adjusting !== null}
                                className="px-2 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-[10px] font-semibold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 disabled:opacity-50"
                              >
                                Move to {typeConfig[other].label}
                              </button>
                            ))}
                            <button
                              onClick={() => adjustPick(rec.matchId, 'replace')}
                              disabled={adjusting !== null || (rec.alternatives ?? []).length === 0}
                              className="px-2 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-100 dark:hover:bg-indigo-500/20 disabled:opacity-50"
                            >
                              Replace with 2nd best
                            </button>
                            {adjusting?.startsWith(`${rec.matchId}:`) && (
                              <Loader2 size={12} className="animate-spin text-zinc-400" />
                            )}
                          </div>
                        )}
                        {rec.pickReason && (
                          <p className="mt-1 text-[11px] text-indigo-600 dark:text-indigo-400"><span className="font-semibold">Why this market:</span> {rec.pickReason}</p>
                        )}
                        {rec.reasoning.length > 0 && (
                          <ul className="mt-2 space-y-1">
                            {rec.reasoning.map((r, i) => (
                              <li key={i} className="text-xs text-zinc-500 dark:text-zinc-400 flex items-start gap-2">
                                <CheckCircle2 size={10} className="shrink-0 mt-0.5" />
                                {r}
                              </li>
                            ))}
                          </ul>
                        )}
                        {httpSources(rec.sources).length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1">
                            {httpSources(rec.sources).map((url, i) => (
                              <a
                                key={i}
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[10px] text-indigo-500 hover:underline"
                              >
                                {sourceHost(url)}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

      {/* Settlement Report */}
      {settleReport && (
        <div className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6 space-y-4">
          <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-50">Settlement Report</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <RunStat label="Candidates" value={settleReport.candidates} />
            <RunStat label="Settled" value={settleReport.settled} />
            <RunStat label="Won" value={settleReport.won} />
            <RunStat label="Lost" value={settleReport.lost} />
            <RunStat label="Void" value={settleReport.void} />
            <RunStat label="Left for next run" value={settleReport.skipped} />
          </div>
          {settleReport.errors.length > 0 && (
            <ul className="space-y-1">
              {settleReport.errors.map((error, i) => (
                <li key={i} className="text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
                  <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                  {error}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Proposed picks (AUTO_PUBLISH = "false") */}
      {proposedPicks.length > 0 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 bg-indigo-50 dark:bg-indigo-500/10 rounded-2xl border border-indigo-200 dark:border-indigo-700 p-5">
          <div className="flex items-center gap-2 text-sm text-indigo-900 dark:text-indigo-100">
            <Sparkles size={16} />
            {proposedPicks.length} picks proposed — VIP: {proposedPicks.filter((p) => p.tier === 'vip').length}, Paid: {proposedPicks.filter((p) => p.tier === 'paid').length}, Free: {proposedPicks.filter((p) => p.tier === 'free').length} (unpublished)
          </div>
          <button
            onClick={publishAll}
            disabled={publishing}
            className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all disabled:opacity-50"
          >
            {publishing ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
            Publish all
          </button>
        </div>
      )}

      {/* Results */}
      {result && (
        <div className="space-y-6">
          {/* Status Bar */}
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 p-6">
            <div className="flex items-center gap-3">
              <div className={cn(
                "h-10 w-10 rounded-xl flex items-center justify-center",
                result.status === 'approved' ? 'bg-green-100 dark:bg-green-500/10' :
                result.status === 'rejected' ? 'bg-red-100 dark:bg-red-500/10' :
                'bg-yellow-100 dark:bg-yellow-500/10'
              )}>
                {result.status === 'approved' ? <CheckCircle2 size={20} className="text-green-600" /> :
                 result.status === 'rejected' ? <XCircle size={20} className="text-red-600" /> :
                 <Clock size={20} className="text-yellow-600" />}
              </div>
              <div>
                <p className="text-sm font-bold text-zinc-900 dark:text-zinc-50">
                  Status: <span className="capitalize">{result.status}</span>
                </p>
                <p className="text-xs text-zinc-500">
                  Generated {new Date(result.generatedAt).toLocaleString()} using {result.model}
                </p>
              </div>
            </div>

            {result.status === 'verified' && (
              <div className="flex items-center gap-2">
                {selectedMatches.size > 0 && (
                  <button
                    onClick={applySelected}
                    disabled={approving}
                    className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition-all disabled:opacity-50"
                  >
                    {approving ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
                    Apply Selected ({selectedMatches.size})
                  </button>
                )}
                <button
                  onClick={approveAll}
                  disabled={approving}
                  className="flex items-center gap-2 px-5 py-2.5 bg-green-600 hover:bg-green-700 text-white font-bold rounded-xl transition-all disabled:opacity-50"
                >
                  {approving ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
                  Approve All
                </button>
              </div>
            )}
          </div>

          {/* Stats */}
          <div className="grid grid-cols-3 gap-4">
            {(['free', 'paid', 'vip'] as const).map((type) => {
              const count = type === 'free' ? result.freeRecommendations.length :
                           type === 'paid' ? result.paidRecommendations.length :
                           result.vipRecommendations.length;
              const config = typeConfig[type];
              return (
                <div
                  key={type}
                  onClick={() => setActiveTab(type)}
                  className={cn(
                    "cursor-pointer rounded-2xl border p-4 transition-all",
                    activeTab === type ? config.borderColor : 'border-zinc-200 dark:border-zinc-800',
                    activeTab === type ? config.bgColor : 'bg-white dark:bg-zinc-900/30'
                  )}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <config.icon size={16} className={config.textColor} />
                      <span className={cn("text-sm font-bold", config.textColor)}>{config.label}</span>
                    </div>
                    <span className="text-2xl font-bold text-zinc-900 dark:text-zinc-50">{count}</span>
                  </div>
                  <p className="text-xs text-zinc-500 mt-1">recommendations</p>
                </div>
              );
            })}
          </div>

          {/* Verification Notes */}
          {result.verificationNotes && result.verificationNotes.length > 0 && (
            <div className="bg-yellow-50 dark:bg-yellow-500/5 rounded-2xl border border-yellow-200 dark:border-yellow-500/20 p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-yellow-700 dark:text-yellow-400 mb-2">Verification Notes</p>
              <ul className="space-y-1">
                {result.verificationNotes.map((note, i) => (
                  <li key={i} className="text-xs text-yellow-700 dark:text-yellow-400 flex items-start gap-2">
                    <Shield size={12} className="shrink-0 mt-0.5" />
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Removed Matches */}
          {result.removedMatches && result.removedMatches.length > 0 && (
            <div className="bg-red-50 dark:bg-red-500/5 rounded-2xl border border-red-200 dark:border-red-500/20 p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-red-700 dark:text-red-400 mb-2">
                Removed by Verifier ({result.removedMatches.length})
              </p>
              <ul className="space-y-1">
                {result.removedMatches.map((m, i) => (
                  <li key={i} className="text-xs text-red-700 dark:text-red-400 flex items-start gap-2">
                    <XCircle size={12} className="shrink-0 mt-0.5" />
                    {m.matchId}: {m.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Recommendations Grid */}
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-50">
                {typeConfig[activeTab].label} Recommendations
              </h3>
              <div className="flex items-center gap-3">
                {currentRecs.length > 0 && result?.status === 'verified' && (
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={selectAllInTab}
                      className="text-xs px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700 font-medium transition-colors"
                    >
                      Select All
                    </button>
                    <button
                      onClick={deselectAllInTab}
                      className="text-xs px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700 font-medium transition-colors"
                    >
                      Deselect All
                    </button>
                  </div>
                )}
                <span className="text-xs text-zinc-500">{currentRecs.length} matches</span>
              </div>
            </div>

            {currentRecs.length === 0 ? (
              <div className="text-center py-12 text-zinc-400 border-2 border-dashed border-zinc-200 dark:border-zinc-800 rounded-2xl">
                <Zap size={32} className="mx-auto mb-2 opacity-50" />
                <p className="text-sm">No recommendations in this category</p>
              </div>
            ) : (
              <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
                {currentRecs.map((rec, i) => (
                  <RecommendationCard
                    key={`${rec.matchId}-${i}`}
                    rec={rec}
                    logos={logosByMatch[rec.matchId]}
                    isSelected={selectedMatches.has(rec.matchId)}
                    onToggle={() => toggleMatch(rec.matchId)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Empty State */}
      {!result && !loading && (
        <div className="text-center py-20 text-zinc-400 border-2 border-dashed border-zinc-200 dark:border-zinc-800 rounded-3xl bg-zinc-50/50 dark:bg-zinc-900/20">
          <div className="h-16 w-16 rounded-full bg-white dark:bg-zinc-800 flex items-center justify-center shadow-sm border border-zinc-100 dark:border-zinc-700 mx-auto mb-4">
            <Brain size={32} className="text-zinc-300" />
          </div>
          <p className="text-lg font-bold text-zinc-900 dark:text-zinc-50 mb-1">No Analysis Yet</p>
          <p className="text-sm max-w-[320px] mx-auto">
            Select a date and click &quot;Run Analysis&quot; to generate AI-powered match recommendations.
          </p>
        </div>
      )}

      {/* History */}
      {history.length > 0 && (
        <div className="space-y-4">
          <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-50">Analysis History</h3>
          <div className="bg-white dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-zinc-50 dark:bg-zinc-900/50 border-b border-zinc-200 dark:border-zinc-800">
                <tr>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-zinc-500 uppercase">Date</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-zinc-500 uppercase">Type</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-zinc-500 uppercase">Status</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-zinc-500 uppercase">Matches</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-zinc-500 uppercase">Generated</th>
                </tr>
              </thead>
              <tbody>
                {history.slice(0, 10).map((h) => (
                  <tr
                    key={h._id}
                    className="border-b border-zinc-100 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/50 cursor-pointer"
                    onClick={() => {
                      setSelectedDate(h.date);
                      setResult(h);
                    }}
                  >
                    <td className="px-4 py-3 font-medium text-zinc-900 dark:text-zinc-50">{h.date}</td>
                    <td className="px-4 py-3 capitalize text-zinc-600 dark:text-zinc-400">{h.analysisType}</td>
                    <td className="px-4 py-3">
                      <span className={cn(
                        "px-2 py-0.5 rounded text-[10px] font-bold capitalize",
                        h.status === 'approved' ? 'bg-green-100 text-green-700' :
                        h.status === 'rejected' ? 'bg-red-100 text-red-700' :
                        h.status === 'verified' ? 'bg-yellow-100 text-yellow-700' :
                        'bg-zinc-100 text-zinc-600'
                      )}>
                        {h.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-zinc-600 dark:text-zinc-400">
                      {h.freeRecommendations.length + h.paidRecommendations.length + h.vipRecommendations.length}
                    </td>
                    <td className="px-4 py-3 text-zinc-400 text-xs">{new Date(h.generatedAt).toLocaleDateString()}</td>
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
