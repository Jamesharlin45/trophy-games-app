import { describe, expect, it } from 'bun:test';
import {
    gradeMarket,
    gradePickDetailed,
    pickText,
    type MatchScores,
} from '../lib/grading';

const ft = (home: number, away: number, extra: Partial<MatchScores> = {}): MatchScores => ({
    home,
    away,
    ...extra,
});

describe('1X2 / match result', () => {
    it('grades a home win phrase', () => {
        expect(gradeMarket('Home Win', ft(2, 1))).toBe('won');
    });

    it('grades a home win phrase as lost on an away win', () => {
        expect(gradeMarket('Home Win', ft(0, 1))).toBe('lost');
    });

    it('grades an away win phrase', () => {
        expect(gradeMarket('Away Win', ft(0, 2))).toBe('won');
    });

    it('grades a draw phrase', () => {
        expect(gradeMarket('Draw', ft(1, 1))).toBe('won');
    });

    it('grades a draw phrase as lost when there is a winner', () => {
        expect(gradeMarket('Draw', ft(2, 1))).toBe('lost');
    });

    it('grades the 1X2 code 1', () => {
        expect(gradeMarket('1', ft(3, 0))).toBe('won');
    });

    it('grades the 1X2 code 2', () => {
        expect(gradeMarket('2', ft(0, 3))).toBe('won');
    });

    it('grades the 1X2 code X on a draw', () => {
        expect(gradeMarket('X', ft(0, 0))).toBe('won');
    });

    it('grades a team name pick', () => {
        expect(gradeMarket('Arsenal to win', ft(2, 0), 'Arsenal', 'Chelsea')).toBe('won');
    });

    it('grades a French home pick', () => {
        expect(gradeMarket('Victoire Domicile', ft(1, 0))).toBe('won');
    });

    it('grades a Spanish away pick', () => {
        expect(gradeMarket('Gana Visitante', ft(0, 1))).toBe('won');
    });

    it('ignores "winner" noise words', () => {
        expect(gradeMarket('Match Winner Home', ft(2, 0))).toBe('won');
    });
});

describe('double chance', () => {
    it('grades 1X on a draw', () => {
        expect(gradeMarket('1X', ft(1, 1))).toBe('won');
    });

    it('grades 1X on an away win as lost', () => {
        expect(gradeMarket('1X', ft(0, 1))).toBe('lost');
    });

    it('grades X2 on an away win', () => {
        expect(gradeMarket('X2', ft(0, 2))).toBe('won');
    });

    it('grades 12 on a draw as lost', () => {
        expect(gradeMarket('12', ft(2, 2))).toBe('lost');
    });

    it('grades "Home or Draw"', () => {
        expect(gradeMarket('Home or Draw', ft(1, 1))).toBe('won');
    });

    it('grades "Away or Draw" on a draw', () => {
        expect(gradeMarket('Away or Draw', ft(0, 0))).toBe('won');
    });

    it('grades a "Double chance X2" phrase', () => {
        expect(gradeMarket('Double chance X2', ft(1, 2))).toBe('won');
    });

    it('grades a French double chance', () => {
        expect(gradeMarket('Domicile ou Nul', ft(2, 0))).toBe('won');
    });
});

describe('draw no bet', () => {
    it('voids a home DNB on a draw', () => {
        expect(gradeMarket('Home Draw No Bet', ft(1, 1))).toBe('void');
    });

    it('wins an away DNB when away wins', () => {
        expect(gradeMarket('Away Draw No Bet', ft(0, 2))).toBe('won');
    });

    it('loses a DNB when the chosen side loses', () => {
        expect(gradeMarket('Home Draw No Bet', ft(0, 1))).toBe('lost');
    });

    it('grades the DNB 1 compact form', () => {
        expect(gradeMarket('DNB 1', ft(2, 0))).toBe('won');
    });

    it('voids the plain DNB form on a draw', () => {
        expect(gradeMarket('Draw No Bet', ft(2, 2))).toBe('void');
    });
});

describe('over / under and pushes', () => {
    it('wins over 2.5 with three goals', () => {
        expect(gradeMarket('Over 2.5', ft(2, 1))).toBe('won');
    });

    it('wins under 2.5 with two goals', () => {
        expect(gradeMarket('Under 2.5', ft(1, 1))).toBe('won');
    });

    it('loses over 2.5 with two goals', () => {
        expect(gradeMarket('Over 2.5', ft(1, 1))).toBe('lost');
    });

    it('loses under 2.5 with three goals', () => {
        expect(gradeMarket('Under 2.5', ft(2, 1))).toBe('lost');
    });

    it('voids over 3.0 on an integer push', () => {
        expect(gradeMarket('Over 3.0', ft(2, 1))).toBe('void');
    });

    it('voids under 3.0 on an integer push', () => {
        expect(gradeMarket('Under 3.0', ft(3, 0))).toBe('void');
    });

    it('settles over 2.25 as a half loss when total is 2', () => {
        expect(gradeMarket('Over 2.25', ft(1, 1))).toBe('lost');
    });

    it('wins over 2.25 when total is 3', () => {
        expect(gradeMarket('Over 2.25', ft(2, 1))).toBe('won');
    });

    it('wins under 2.75 when total is 2', () => {
        expect(gradeMarket('Under 2.75', ft(1, 1))).toBe('won');
    });

    it('settles under 2.75 as a half loss when total is 3', () => {
        expect(gradeMarket('Under 2.75', ft(2, 1))).toBe('lost');
    });

    it('settles over 2.75 as a half win when total is 3', () => {
        expect(gradeMarket('Over 2.75', ft(2, 1))).toBe('won');
    });

    it('wins over 0.5 when a goal is scored', () => {
        expect(gradeMarket('Over 0.5', ft(1, 0))).toBe('won');
    });

    it('loses over 0.5 on a goalless draw', () => {
        expect(gradeMarket('Over 0.5', ft(0, 0))).toBe('lost');
    });

    it('wins under 0.5 on a goalless draw', () => {
        expect(gradeMarket('Under 0.5', ft(0, 0))).toBe('won');
    });

    it('parses the French over form', () => {
        expect(gradeMarket('Plus de 1.5', ft(1, 1))).toBe('won');
    });
});

describe('both teams to score', () => {
    it('wins BTTS when both score', () => {
        expect(gradeMarket('Both Teams to Score', ft(1, 2))).toBe('won');
    });

    it('loses BTTS when one side fails to score', () => {
        expect(gradeMarket('Both Teams to Score', ft(1, 0))).toBe('lost');
    });

    it('wins BTTS yes', () => {
        expect(gradeMarket('BTTS Yes', ft(2, 2))).toBe('won');
    });

    it('wins BTTS no', () => {
        expect(gradeMarket('BTTS No', ft(2, 0))).toBe('won');
    });

    it('grades the GG code', () => {
        expect(gradeMarket('GG', ft(1, 1))).toBe('won');
    });

    it('grades the NG code', () => {
        expect(gradeMarket('NG', ft(0, 0))).toBe('won');
    });

    it('grades the Spanish BTTS phrase', () => {
        expect(gradeMarket('Ambos Equipos Marcan', ft(1, 1))).toBe('won');
    });
});

describe('correct score', () => {
    it('wins an exact correct score', () => {
        expect(gradeMarket('Correct Score 2-1', ft(2, 1))).toBe('won');
    });

    it('loses a correct score that does not match', () => {
        expect(gradeMarket('Correct Score 1-0', ft(2, 1))).toBe('lost');
    });

    it('leaves a correct score without a number to the AI', () => {
        expect(gradeMarket('Correct Score', ft(2, 1))).toBe(null);
    });
});

describe('first half markets', () => {
    it('wins first half over 1.5 when the half has two goals', () => {
        expect(gradeMarket('First Half Over 1.5', ft(2, 1, { htHome: 1, htAway: 1 }))).toBe('won');
    });

    it('wins first half under 0.5 on a goalless half', () => {
        expect(gradeMarket('First Half Under 0.5', ft(3, 2, { htHome: 0, htAway: 0 }))).toBe('won');
    });

    it('wins a first half home result', () => {
        expect(gradeMarket('1st Half Home Win', ft(1, 2, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('wins first half BTTS', () => {
        expect(gradeMarket('First Half Both Teams to Score', ft(2, 1, { htHome: 1, htAway: 1 }))).toBe('won');
    });

    it('loses first half over 0.5 on a goalless half', () => {
        expect(gradeMarket('First Half Over 0.5', ft(2, 1, { htHome: 0, htAway: 0 }))).toBe('lost');
    });

    it('wins a first half correct score', () => {
        expect(gradeMarket('First half correct score 1-0', ft(3, 0, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('leaves a first half market pending without a half-time score', () => {
        expect(gradeMarket('First Half Over 0.5', ft(2, 1))).toBe(null);
    });
});

describe('HT/FT', () => {
    it('wins home/home', () => {
        expect(gradeMarket('HT/FT Home/Home', ft(2, 1, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('wins draw/home', () => {
        expect(gradeMarket('HT/FT Draw/Home', ft(2, 1, { htHome: 0, htAway: 0 }))).toBe('won');
    });

    it('wins home/away', () => {
        expect(gradeMarket('HT/FT Home/Away', ft(1, 2, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('grades the 1/1 code form', () => {
        expect(gradeMarket('HT/FT 1/1', ft(3, 0, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('grades the X/2 code form', () => {
        expect(gradeMarket('HT/FT X/2', ft(0, 2, { htHome: 0, htAway: 0 }))).toBe('won');
    });

    it('wins home/draw', () => {
        expect(gradeMarket('HT/FT Home/Draw', ft(1, 1, { htHome: 1, htAway: 0 }))).toBe('won');
    });

    it('leaves HT/FT pending without a half-time score', () => {
        expect(gradeMarket('HT/FT Home/Home', ft(2, 1))).toBe(null);
    });
});

describe('team totals', () => {
    it('wins a home team total over', () => {
        expect(gradeMarket('Home Team Total Over 1.5', ft(2, 0))).toBe('won');
    });

    it('wins an away team total under', () => {
        expect(gradeMarket('Away Team Total Under 1.5', ft(2, 1))).toBe('won');
    });

    it('voids an integer team total push', () => {
        expect(gradeMarket('Home Team Total Over 2.0', ft(2, 0))).toBe('void');
    });

    it('loses an away team total over', () => {
        expect(gradeMarket('Away Team Total Over 1.5', ft(2, 1))).toBe('lost');
    });
});

describe('win to nil and clean sheet', () => {
    it('wins home win to nil', () => {
        expect(gradeMarket('Home Win to Nil', ft(2, 0))).toBe('won');
    });

    it('loses home win to nil when the opponent scores', () => {
        expect(gradeMarket('Home Win to Nil', ft(2, 1))).toBe('lost');
    });

    it('wins away win to nil', () => {
        expect(gradeMarket('Away Win to Nil', ft(0, 2))).toBe('won');
    });

    it('wins a home clean sheet', () => {
        expect(gradeMarket('Home Clean Sheet', ft(1, 0))).toBe('won');
    });

    it('wins an away clean sheet on a goalless draw', () => {
        expect(gradeMarket('Away Clean Sheet', ft(0, 0))).toBe('won');
    });

    it('loses a home clean sheet when the opponent scores', () => {
        expect(gradeMarket('Clean Sheet - Home', ft(0, 2))).toBe('lost');
    });
});

describe('asian handicap', () => {
    it('wins a home -1 handicap', () => {
        expect(gradeMarket('Home Asian Handicap -1', ft(2, 0))).toBe('won');
    });

    it('voids a home -2 handicap on a two-goal win', () => {
        expect(gradeMarket('Home Asian Handicap -2', ft(2, 0))).toBe('void');
    });

    it('loses a home -1.5 handicap on a one-goal win', () => {
        expect(gradeMarket('Home Asian Handicap -1.5', ft(1, 0))).toBe('lost');
    });

    it('wins an away +1 handicap on a draw', () => {
        expect(gradeMarket('Away Asian Handicap +1', ft(1, 1))).toBe('won');
    });

    it('settles home -0.25 as a half loss on a draw', () => {
        expect(gradeMarket('Home Asian Handicap -0.25', ft(1, 1))).toBe('lost');
    });

    it('settles home -0.75 as a half win on a one-goal win', () => {
        expect(gradeMarket('Home AH -0.75', ft(1, 0))).toBe('won');
    });

    it('settles away +0.25 as a half win on a draw', () => {
        expect(gradeMarket('Away Asian Handicap +0.25', ft(1, 1))).toBe('won');
    });

    it('wins away +0.75 when the away side wins by one', () => {
        expect(gradeMarket('Away Asian Handicap +0.75', ft(0, 1))).toBe('won');
    });

    it('voids home +1 when the home side loses by one', () => {
        expect(gradeMarket('Home Asian Handicap +1', ft(0, 1))).toBe('void');
    });
});

describe('total goals specials', () => {
    it('wins an exact total goals market', () => {
        expect(gradeMarket('Total Goals 3', ft(2, 1))).toBe('won');
    });

    it('loses an exact total goals market', () => {
        expect(gradeMarket('Total Goals 2', ft(2, 1))).toBe('lost');
    });

    it('wins a total goals range', () => {
        expect(gradeMarket('Goals 2-4', ft(2, 1))).toBe('won');
    });

    it('wins odd total goals', () => {
        expect(gradeMarket('Total Goals Odd', ft(2, 1))).toBe('won');
    });

    it('wins even total goals', () => {
        expect(gradeMarket('Even Goals', ft(1, 1))).toBe('won');
    });

    it('loses an odd total when the total is even', () => {
        expect(gradeMarket('Total goals Odd', ft(1, 1))).toBe('lost');
    });
});

describe('statistics markets', () => {
    it('wins corners over with stored stats', () => {
        expect(gradeMarket('Corners Over 9.5', ft(1, 0, { stats: { corners: { home: 6, away: 4 } } }))).toBe('won');
    });

    it('loses corners under with stored stats', () => {
        expect(gradeMarket('Corners Under 9.5', ft(1, 0, { stats: { corners: { home: 6, away: 4 } } }))).toBe('lost');
    });

    it('wins cards over with stored stats', () => {
        expect(gradeMarket('Cards Over 3.5', ft(1, 0, { stats: { cards: { home: 2, away: 2 } } }))).toBe('won');
    });

    it('wins cards under with stored yellow cards', () => {
        expect(gradeMarket('Cards Under 3.5', ft(1, 0, { stats: { yellowCards: { home: 1, away: 1 } } }))).toBe('won');
    });

    it('leaves corners pending without stored stats', () => {
        expect(gradeMarket('Corners Over 9.5', ft(1, 0))).toBe(null);
    });

    it('leaves cards pending without stored stats', () => {
        expect(gradeMarket('Cards Over 3.5', ft(1, 0))).toBe(null);
    });

    it('voids a corners integer line that lands exactly on the total', () => {
        expect(gradeMarket('Corners Over 10', ft(1, 0, { stats: { corners: { home: 7, away: 3 } } }))).toBe('void');
        expect(gradeMarket('Corners Under 10', ft(1, 0, { stats: { corners: { home: 7, away: 3 } } }))).toBe('void');
    });

    it('counts red cards in the card total when present', () => {
        expect(gradeMarket('Cards Over 4.5', ft(1, 0, { stats: { cards: { home: 3, away: 2 } } }))).toBe('won');
        expect(gradeMarket('Cards Under 4.5', ft(1, 0, { stats: { cards: { home: 3, away: 2 } } }))).toBe('lost');
    });

    it('prefers the explicit card total over the yellow-card fallback', () => {
        const stats = {
            cards: { home: 1, away: 1 },
            yellowCards: { home: 4, away: 4 },
        };
        expect(gradeMarket('Cards Under 3.5', ft(1, 0, { stats }))).toBe('won');
    });

    it('settles a zero-corner under when both sides had none', () => {
        expect(gradeMarket('Corners Under 0.5', ft(1, 0, { stats: { corners: { home: 0, away: 0 } } }))).toBe('won');
    });

    it('explains why a corners pick stays pending', () => {
        const detail = gradePickDetailed({ text: 'Corners Over 9.5' }, ft(1, 0));
        expect(detail.outcome).toBe(null);
        expect(detail.reason).toContain('corner statistics unavailable');
    });
});

describe('structured AI fields and ungradable picks', () => {
    it('prefers structured over/under fields', () => {
        const detail = gradePickDetailed(
            { market: 'Over/Under', selection: 'Over', line: 2.5 },
            ft(2, 1),
        );
        expect(detail.outcome).toBe('won');
    });

    it('prefers a structured 1X2 selection', () => {
        const detail = gradePickDetailed({ market: '1X2', selection: 'Home' }, ft(2, 0));
        expect(detail.outcome).toBe('won');
    });

    it('prefers a structured asian handicap line', () => {
        const detail = gradePickDetailed(
            { market: 'Asian Handicap', selection: 'Away', line: 1 },
            ft(1, 1),
        );
        expect(detail.outcome).toBe('won');
    });

    it('prefers a structured BTTS selection', () => {
        const detail = gradePickDetailed(
            { market: 'Both Teams to Score', selection: 'No' },
            ft(2, 0),
        );
        expect(detail.outcome).toBe('won');
    });

    it('prefers a structured draw no bet selection', () => {
        const detail = gradePickDetailed({ market: 'Draw No Bet', selection: 'Home' }, ft(1, 1));
        expect(detail.outcome).toBe('void');
    });

    it('exposes the canonical text through pickText', () => {
        expect(pickText({ market: 'Over/Under', selection: 'Under', line: 3.5 })).toBe('Under 3.5');
    });

    it('returns null for an unknown market', () => {
        expect(gradeMarket('Manager to wear a hat', ft(1, 0))).toBe(null);
    });

    it('returns null when the final score is missing', () => {
        expect(gradeMarket('Over 2.5', { home: null, away: null })).toBe(null);
    });
});
