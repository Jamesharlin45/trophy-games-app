import { describe, expect, it } from 'bun:test';
import { computeEdge, computeValueScore, passesTierPolicy, rankPicksInCode, type PerMatchResult } from '../lib/db/analysis-run';

function pick(partial: Partial<PerMatchResult>): PerMatchResult {
  return {
    matchId: partial.matchId ?? 'm1',
    pick: partial.pick ?? 'Pick',
    confidence: partial.confidence ?? 70,
    risk: partial.risk ?? 'medium',
    suggestedBet: partial.suggestedBet ?? 'Pick',
    reasoning: partial.reasoning ?? ['r1', 'r2', 'r3'],
    sources: [],
    homeTeam: 'H', awayTeam: 'A', league: 'L', timestamp: '2026-01-01T00:00:00Z',
    oddsScore: 0,
    market: partial.market ?? 'total_goals',
    selection: partial.selection ?? 'over',
    line: partial.line ?? 2.5,
    pickReason: partial.pickReason ?? 'reason',
    probability: partial.probability,
    edge: partial.edge,
    valueScore: partial.valueScore,
    pickOdds: partial.pickOdds,
    oddsBookmakers: partial.oddsBookmakers ?? 2,
    oddsFetchedAt: partial.oddsFetchedAt ?? '2026-01-01T00:00:00Z',
  };
}

describe('edge and value', () => {
  it('computes edge = probability - (100/odds)', () => {
    expect(computeEdge(60, 2.0)).toBe(10);
    expect(computeEdge(50, 2.0)).toBe(0);
    expect(computeEdge(40, 2.0)).toBe(-10);
  });
  it('returns null edge when odds missing', () => {
    expect(computeEdge(70, null)).toBeNull();
    expect(computeEdge(70, undefined)).toBeNull();
  });
  it('computes value score as EV', () => {
    expect(Math.abs((computeValueScore(50, 2.2) ?? 0) - 0.1) < 0.0001).toBe(true);
    expect(Math.abs((computeValueScore(50, 2.0) ?? 0) - 0) < 0.0001).toBe(true);
  });
});

describe('tier policy', () => {
  it('FREE accepts safest markets within odds/prob band', () => {
    expect(passesTierPolicy(pick({ market: 'double_chance', selection: '1X', line: null, confidence: 78, probability: 78, pickOdds: 1.55 }), 'free')).toBe(true);
    expect(passesTierPolicy(pick({ market: 'total_goals', selection: 'over', line: 1.5, confidence: 80, probability: 80, pickOdds: 1.50 }), 'free')).toBe(true);
  });
  it('FREE rejects low prob / bad odds / wrong market', () => {
    expect(passesTierPolicy(pick({ market: 'double_chance', selection: '1X', line: null, confidence: 70, probability: 70, pickOdds: 1.55 }), 'free')).toBe(false);
    expect(passesTierPolicy(pick({ market: 'double_chance', selection: '1X', line: null, confidence: 80, probability: 80, pickOdds: 2.10 }), 'free')).toBe(false);
    expect(passesTierPolicy(pick({ market: '1x2', selection: 'home', line: null, confidence: 80, probability: 80, pickOdds: 1.60 }), 'free')).toBe(false);
    expect(passesTierPolicy(pick({ market: 'total_goals', selection: 'over', line: 2.5, confidence: 80, probability: 80, pickOdds: 1.60 }), 'free')).toBe(false);
  });
  it('VIP accepts mid odds/prob and rejects disallowed markets', () => {
    expect(passesTierPolicy(pick({ market: '1x2', selection: 'home', line: null, confidence: 65, probability: 65, pickOdds: 2.10 }), 'vip')).toBe(true);
    expect(passesTierPolicy(pick({ market: 'ht_ft', selection: 'home_home', line: null, confidence: 70, probability: 70, pickOdds: 2.10 }), 'vip')).toBe(false);
    expect(passesTierPolicy(pick({ market: 'correct_score', selection: '2-1', line: null, confidence: 70, probability: 70, pickOdds: 2.10 }), 'vip')).toBe(false);
  });
  it('PAID requires positive edge >= 8 and odds >= 2.5', () => {
    expect(passesTierPolicy(pick({ market: 'correct_score', selection: '2-1', line: null, confidence: 30, probability: 30, pickOdds: 4.5, edge: computeEdge(30, 4.5) }), 'paid')).toBe(false);
    expect(passesTierPolicy(pick({ market: 'win_both_halves', selection: 'home', line: null, confidence: 40, probability: 40, pickOdds: 3.5, edge: computeEdge(40, 3.5) }), 'paid')).toBe(true); // edge = 40 - 28.57 = 11.43
    expect(passesTierPolicy(pick({ market: 'ht_ft', selection: 'home_draw', line: null, confidence: 40, probability: 40, pickOdds: 2.0, edge: computeEdge(40, 2.0) }), 'paid')).toBe(false); // odds too low
  });
  it('PAID rejects when odds missing (cannot prove edge)', () => {
    expect(passesTierPolicy(pick({ market: 'correct_score', selection: '2-1', line: null, confidence: 80, probability: 80, pickOdds: null }), 'paid')).toBe(false);
  });
});

describe('forced fill', () => {
  it('fills one tier when a single candidate misses every threshold', () => {
    // Thresholds are preferences: the match is still assigned to exactly one
    // tier instead of being dropped.
    const split = rankPicksInCode([
      pick({ matchId: 'a', market: '1x2', selection: 'home', line: null, confidence: 55, probability: 55, pickOdds: 1.8 }), // too low for free/vip, no edge for paid
    ]);
    const assigned = [...split.free, ...split.vip, ...split.paid];
    expect(assigned).toEqual(['a']);
  });
});
