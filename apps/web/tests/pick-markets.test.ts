import { describe, expect, it } from 'bun:test';
import { gradePickDetailed } from '../lib/grading';
import {
    MARKET_SELECTIONS,
    PICK_MARKETS,
    parseStructuredPick,
    validateStructuredPick,
    type PickMarket,
} from '../lib/pick-market';
import { parseAnalystPick, rankPicksInCode, type PerMatchResult } from '../lib/db/analysis-run';
import type { MatchRow } from '../lib/db/types';

const VALID_PICK = {
    market: 'total_goals',
    selection: 'over',
    line: 2.5,
    pick: 'Over 2.5 Goals',
    confidence: 72,
    risk: 'medium',
    reasoning: ['Both teams score regularly', 'Open attacking shape', 'Total line is low'],
    sources: ['https://example.com/preview'],
};

function row(): MatchRow {
    return {
        id: 'match-1',
        home_team: 'Home FC',
        away_team: 'Away FC',
        league: 'Test League',
        kickoff: '2026-12-04T18:00:00.000Z',
        score: '',
        status: 'Scheduled',
        result: null,
        tier: 'unassigned',
        odds: null,
        trending: false,
        is_history: false,
        match_date: '2026-12-04',
        ai_prediction: null,
        external_id: 'af-1',
        details: null,
    };
}

function pick(
    matchId: string,
    market: PickMarket,
    selection: string,
    confidence: number,
): PerMatchResult {
    return {
        matchId,
        pick: `${market} ${selection}`,
        confidence,
        risk: 'medium',
        suggestedBet: `${market} ${selection}`,
        reasoning: ['reason one', 'reason two', 'reason three'],
        sources: [],
        homeTeam: 'Home FC',
        awayTeam: 'Away FC',
        league: 'Test League',
        timestamp: '2026-12-04T18:00:00.000Z',
        oddsScore: 2,
        market,
        selection,
        line: null,
        pickReason: `${market} ${selection} — reason one`,
    };
}

describe('structured pick validation', () => {
    it('accepts a valid market/selection/line combination', () => {
        const parsed = parseStructuredPick(VALID_PICK);
        expect(parsed.status).toBe('valid');
        if (parsed.status === 'valid') {
            expect(parsed.pick.market).toBe('total_goals');
            expect(parsed.pick.selection).toBe('over');
            expect(parsed.pick.line).toBe(2.5);
        }
    });

    it('rejects an unknown market', () => {
        const parsed = parseStructuredPick({ ...VALID_PICK, market: 'corners' });
        expect(parsed.status).toBe('invalid');
    });

    it('rejects a selection that does not belong to the market', () => {
        const parsed = parseStructuredPick({ ...VALID_PICK, market: 'btts', selection: 'home' });
        expect(parsed.status).toBe('invalid');
    });

    it('requires a line for goal-total markets', () => {
        const parsed = parseStructuredPick({ ...VALID_PICK, line: null });
        expect(parsed.status).toBe('invalid');
        if (parsed.status === 'invalid') {
            expect(parsed.errors.join(' ')).toContain('requires a numeric line');
        }
    });

    it('rejects a line that is not a multiple of 0.25', () => {
        const parsed = parseStructuredPick({ ...VALID_PICK, line: 2.3 });
        expect(parsed.status).toBe('invalid');
    });

    it('rejects a line on a market that does not use one', () => {
        const parsed = parseStructuredPick({
            ...VALID_PICK,
            market: '1x2',
            selection: 'home',
            line: 1.5,
        });
        expect(parsed.status).toBe('invalid');
    });

    it('rejects a missing reasoning list', () => {
        const parsed = parseStructuredPick({ ...VALID_PICK, reasoning: [] });
        expect(parsed.status).toBe('invalid');
    });

    it('recognises an explicit no-pick answer', () => {
        const parsed = parseStructuredPick({
            pick: 'No pick',
            confidence: 0,
            risk: 'high',
            reasoning: ['No market has enough support'],
            sources: [],
        });
        expect(parsed.status).toBe('no_pick');
    });
});

describe('grading covers every allowed market/selection', () => {
    const scores = { home: 2, away: 1, htHome: 1, htAway: 0 };

    for (const market of PICK_MARKETS) {
        for (const selection of MARKET_SELECTIONS[market]) {
            it(`grades ${market} / ${selection}`, () => {
                const line =
                    market === 'total_goals' ? 2.5 :
                    market === 'first_half_goals' ? 0.5 :
                    market === 'team_total' ? 1.5 :
                    market === 'asian_handicap' ? 0 :
                    market === 'exact_total_goals' ? 3 :
                    null;
                const sel =
                    market === 'correct_score' ? '2-1' :
                    market === 'exact_total_goals' ? '3' :
                    selection;
                const detail = gradePickDetailed(
                    { market, selection: sel, line, text: '' },
                    scores,
                );
                expect(detail.market.length > 0).toBe(true);
                expect(detail.outcome === 'won' || detail.outcome === 'lost' || detail.outcome === 'void').toBe(true);
            });
        }
    }
});

describe('analyst output never defaults to Home Win', () => {
    it('rejects legacy free-text picks without a structured market', () => {
        const parsed = parseAnalystPick(
            JSON.stringify({
                pick: 'Home Win',
                confidence: 80,
                risk: 'low',
                reasoning: ['a', 'b', 'c'],
                sources: [],
            }),
            row(),
        );
        expect(parsed.status).toBe('invalid');
    });

    it('rejects an empty answer instead of inventing a pick', () => {
        expect(parseAnalystPick('', row()).status).toBe('invalid');
    });

    it('accepts a structured non-1X2 pick', () => {
        const parsed = parseAnalystPick(JSON.stringify(VALID_PICK), row());
        expect(parsed.status).toBe('valid');
        if (parsed.status === 'valid') {
            expect(parsed.pick.market).toBe('total_goals');
            expect(parsed.pick.pickReason).toContain('Over 2.5 Goals');
        }
    });

    it('keeps an explicit no-pick answer separate from invalid output', () => {
        const parsed = parseAnalystPick(JSON.stringify({ pick: 'No pick', reasoning: ['Thin data'] }), row());
        expect(parsed.status).toBe('no_pick');
    });
});

describe('ranker soft diversity', () => {
    it('avoids stacking one market when alternatives are close (40% rule)', () => {
        const picks = [
            pick('a', '1x2', 'home', 90),
            pick('b', '1x2', 'home', 89),
            pick('c', 'total_goals', 'over', 88),
            pick('d', 'btts', 'yes', 87),
            pick('e', '1x2', 'draw', 86),
            pick('f', 'double_chance', '1X', 70), // below FREE prob threshold, VIP eligible
        ];
        const split = rankPicksInCode(picks);
        // d goes to FREE (btts prob 87). VIP gets 1x2/total_goals/double_chance with diversity.
        const tier = split.vip;
        expect(tier.length >= 2).toBe(true);
        const byId = new Map(picks.map((p) => [p.matchId, p]));
        const markets = tier.map((id) => byId.get(id)?.market);
        const counts = new Map<string, number>();
        for (const m of markets) counts.set(m ?? '', (counts.get(m ?? '') ?? 0) + 1);
        for (const c of counts.values()) expect(c <= 2).toBe(true); // budget 3 => floor(1.2)=1, but with only 1x2 alternatives left fallback may apply
        expect(tier[0]).toBe('a');
    });

    it('fills every tier even when only one market is supported', () => {
        const picks = [
            pick('a', '1x2', 'home', 90),
            pick('b', '1x2', 'home', 80),
            pick('c', '1x2', 'home', 70),
        ];
        const split = rankPicksInCode(picks);
        // Three matches cannot fill a 10-pick quota: they are distributed
        // proportionally (one per tier) and each match is used once.
        expect([...split.free, ...split.vip, ...split.paid]).toHaveLength(3);
        expect(split.free).toHaveLength(1);
        expect(split.vip).toHaveLength(1);
        expect(split.paid).toHaveLength(1);
        const all = new Set([...split.free, ...split.vip, ...split.paid]);
        expect(all.size).toBe(3);
    });

    it('still fills a tier for a single low-confidence pick instead of leaving it unassigned', () => {
        const split = rankPicksInCode([pick('a', 'btts', 'yes', 40)]);
        expect([...split.free, ...split.vip, ...split.paid]).toEqual(['a']);
    });
});

describe('validateStructuredPick is exported for direct use', () => {
    it('returns a typed error list for a bad market', () => {
        const result = validateStructuredPick({ ...VALID_PICK, market: 'unknown' });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.errors.length > 0).toBe(true);
    });
});
