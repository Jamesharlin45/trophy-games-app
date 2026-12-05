import { describe, expect, it } from 'bun:test';
import { gradeMarket, gradePickDetailed, type MatchScores } from '../lib/grading';

const ft = (home: number, away: number, extra: Partial<MatchScores> = {}): MatchScores => ({ home, away, ...extra });

describe('new markets: correct_score', () => {
  it('wins exact score', () => {
    expect(gradeMarket('Correct Score 2-1', ft(2, 1))).toBe('won');
  });
  it('loses wrong score', () => {
    expect(gradeMarket('Correct Score 2-1', ft(1, 1))).toBe('lost');
  });
  it('grades structured correct score', () => {
    expect(gradePickDetailed({ market: 'correct_score', selection: '2-1', line: null }, ft(2, 1)).outcome).toBe('won');
  });
});

describe('new markets: draw', () => {
  it('wins on draw', () => {
    expect(gradePickDetailed({ market: 'draw', selection: 'yes', line: null }, ft(1, 1)).outcome).toBe('won');
  });
  it('loses on non-draw', () => {
    expect(gradePickDetailed({ market: 'draw', selection: 'yes', line: null }, ft(2, 1)).outcome).toBe('lost');
  });
});

describe('new markets: win_either_half', () => {
  it('wins when team wins first half only', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(1, 1, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('wins when team wins second half only', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(2, 1, { htHome: 0, htAway: 1 })).outcome).toBe('won');
  });
  it('wins when team wins both halves', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(3, 0, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('loses when team wins no half', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(0, 2, { htHome: 0, htAway: 1 })).outcome).toBe('lost');
  });
  it('drawn half does not count as win', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(1, 1, { htHome: 0, htAway: 0 })).outcome).toBe('lost');
  });
  it('needs HT score', () => {
    expect(gradePickDetailed({ market: 'win_either_half', selection: 'home', line: null }, ft(2, 0)).outcome).toBe(null);
  });
});

describe('new markets: win_both_halves', () => {
  it('wins when team wins both halves', () => {
    expect(gradePickDetailed({ market: 'win_both_halves', selection: 'home', line: null }, ft(2, 0, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('loses when only one half won', () => {
    expect(gradePickDetailed({ market: 'win_both_halves', selection: 'home', line: null }, ft(2, 1, { htHome: 1, htAway: 0 })).outcome).toBe('lost');
  });
  it('loses when second half drawn', () => {
    expect(gradePickDetailed({ market: 'win_both_halves', selection: 'away', line: null }, ft(1, 2, { htHome: 0, htAway: 1 })).outcome).toBe('lost');
  });
  it('needs HT score', () => {
    expect(gradePickDetailed({ market: 'win_both_halves', selection: 'home', line: null }, ft(2, 0)).outcome).toBe(null);
  });
});

describe('new markets: both_halves_goals', () => {
  it('wins when team scores in both halves', () => {
    expect(gradePickDetailed({ market: 'both_halves_goals', selection: 'home', line: null }, ft(2, 0, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('loses when team scores only in first half', () => {
    expect(gradePickDetailed({ market: 'both_halves_goals', selection: 'home', line: null }, ft(1, 1, { htHome: 1, htAway: 0 })).outcome).toBe('lost');
  });
  it('loses when team scores only in second half', () => {
    // away scored 0 in 1H and 1 in 2H => did not score in both halves
    expect(gradePickDetailed({ market: 'both_halves_goals', selection: 'away', line: null }, ft(0, 1, { htHome: 0, htAway: 0 })).outcome).toBe('lost');
  });
  it('works for away side', () => {
    expect(gradePickDetailed({ market: 'both_halves_goals', selection: 'away', line: null }, ft(1, 2, { htHome: 1, htAway: 1 })).outcome).toBe('won');
  });
  it('needs HT score', () => {
    expect(gradePickDetailed({ market: 'both_halves_goals', selection: 'home', line: null }, ft(2, 0)).outcome).toBe(null);
  });
});

describe('new markets: highest_scoring_half', () => {
  it('first half higher', () => {
    expect(gradePickDetailed({ market: 'highest_scoring_half', selection: 'first', line: null }, ft(2, 1, { htHome: 2, htAway: 0 })).outcome).toBe('won');
  });
  it('second half higher (second = FT-HT)', () => {
    expect(gradePickDetailed({ market: 'highest_scoring_half', selection: 'second', line: null }, ft(3, 1, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('equal halves', () => {
    expect(gradePickDetailed({ market: 'highest_scoring_half', selection: 'equal', line: null }, ft(2, 2, { htHome: 1, htAway: 1 })).outcome).toBe('won');
  });
  it('loses when wrong', () => {
    expect(gradePickDetailed({ market: 'highest_scoring_half', selection: 'first', line: null }, ft(1, 3, { htHome: 0, htAway: 1 })).outcome).toBe('lost');
  });
  it('needs HT score', () => {
    expect(gradePickDetailed({ market: 'highest_scoring_half', selection: 'first', line: null }, ft(2, 1)).outcome).toBe(null);
  });
});

describe('new markets: ht_ft', () => {
  it('home/home', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'home_home', line: null }, ft(2, 0, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('draw/home', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'draw_home', line: null }, ft(2, 1, { htHome: 1, htAway: 1 })).outcome).toBe('won');
  });
  it('home/draw', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'home_draw', line: null }, ft(1, 1, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('away/away', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'away_away', line: null }, ft(0, 2, { htHome: 0, htAway: 1 })).outcome).toBe('won');
  });
  it('draw/draw', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'draw_draw', line: null }, ft(0, 0, { htHome: 0, htAway: 0 })).outcome).toBe('won');
  });
  it('home/away comeback', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'home_away', line: null }, ft(1, 2, { htHome: 1, htAway: 0 })).outcome).toBe('won');
  });
  it('away/home comeback', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'away_home', line: null }, ft(2, 1, { htHome: 0, htAway: 1 })).outcome).toBe('won');
  });
  it('away/draw', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'away_draw', line: null }, ft(1, 1, { htHome: 0, htAway: 1 })).outcome).toBe('won');
  });
  it('draw/away', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'draw_away', line: null }, ft(0, 1, { htHome: 0, htAway: 0 })).outcome).toBe('won');
  });
  it('loses wrong combo', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'home_home', line: null }, ft(1, 1, { htHome: 1, htAway: 0 })).outcome).toBe('lost');
  });
  it('needs both scores', () => {
    expect(gradePickDetailed({ market: 'ht_ft', selection: 'home_home', line: null }, ft(2, 0)).outcome).toBe(null);
  });
});

describe('new markets: exact_total_goals', () => {
  it('wins exact total', () => {
    expect(gradePickDetailed({ market: 'exact_total_goals', selection: '3', line: 3 }, ft(2, 1)).outcome).toBe('won');
  });
  it('wins zero', () => {
    expect(gradePickDetailed({ market: 'exact_total_goals', selection: '0', line: 0 }, ft(0, 0)).outcome).toBe('won');
  });
  it('loses wrong total', () => {
    expect(gradePickDetailed({ market: 'exact_total_goals', selection: '2', line: 2 }, ft(2, 1)).outcome).toBe('lost');
  });
});

describe('new markets: odd_even_goals', () => {
  it('odd wins', () => {
    expect(gradePickDetailed({ market: 'odd_even_goals', selection: 'odd', line: null }, ft(2, 1)).outcome).toBe('won');
  });
  it('even wins', () => {
    expect(gradePickDetailed({ market: 'odd_even_goals', selection: 'even', line: null }, ft(2, 2)).outcome).toBe('won');
  });
  it('zero is even', () => {
    expect(gradePickDetailed({ market: 'odd_even_goals', selection: 'even', line: null }, ft(0, 0)).outcome).toBe('won');
  });
  it('odd loses on even total', () => {
    expect(gradePickDetailed({ market: 'odd_even_goals', selection: 'odd', line: null }, ft(1, 1)).outcome).toBe('lost');
  });
});

describe('new markets: result_and_btts', () => {
  it('home yes wins', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'home_yes', line: null }, ft(2, 1)).outcome).toBe('won');
  });
  it('home yes loses when btts no', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'home_yes', line: null }, ft(2, 0)).outcome).toBe('lost');
  });
  it('home no wins', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'home_no', line: null }, ft(2, 0)).outcome).toBe('won');
  });
  it('away yes wins', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'away_yes', line: null }, ft(1, 2)).outcome).toBe('won');
  });
  it('draw yes wins', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'draw_yes', line: null }, ft(1, 1)).outcome).toBe('won');
  });
  it('draw no wins', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'draw_no', line: null }, ft(0, 0)).outcome).toBe('won');
  });
  it('loses when result wrong', () => {
    expect(gradePickDetailed({ market: 'result_and_btts', selection: 'home_yes', line: null }, ft(1, 2)).outcome).toBe('lost');
  });
});
