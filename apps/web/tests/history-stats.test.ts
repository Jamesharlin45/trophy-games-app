import { describe, expect, it } from 'bun:test';
import { summarizeHistoryResults } from '../lib/history-stats';

describe('summarizeHistoryResults', () => {
    it('counts wins and losses and ignores void, pending and unknown values', () => {
        expect(
            summarizeHistoryResults(['win', 'lose', 'win', 'void', 'pending', null, undefined, 'won']),
        ).toEqual({ wins: 2, losses: 1, strikeRate: 67 });
    });

    it('returns zeroes when there is nothing to grade', () => {
        expect(summarizeHistoryResults([])).toEqual({ wins: 0, losses: 0, strikeRate: 0 });
        expect(summarizeHistoryResults(['void', 'pending'])).toEqual({
            wins: 0,
            losses: 0,
            strikeRate: 0,
        });
    });

    it('rounds the strike rate like the route always has', () => {
        expect(summarizeHistoryResults(['win', 'lose', 'lose']).strikeRate).toBe(33);
        expect(summarizeHistoryResults(['win', 'win', 'lose']).strikeRate).toBe(67);
        expect(summarizeHistoryResults(['win']).strikeRate).toBe(100);
        expect(summarizeHistoryResults(['lose']).strikeRate).toBe(0);
    });
});
