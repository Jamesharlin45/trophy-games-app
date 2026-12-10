import { describe, expect, it } from 'bun:test';
import {
    publishGoalPrediction,
    saveGoalDraft,
    type GoalDraftInput,
} from '../lib/db/goals';
import { getPublishingCheck } from '../lib/db/publish-check';
import { gradePickDetailed } from '../lib/grading';
import { buildGoalsModel } from '../lib/goals/model';
import type { TeamRecentMatch } from '../lib/goals/types';
import { createFakeDb, type Row, type Tables } from './helpers/fake-supabase';

const DATE = '2026-12-09';
let counter = 0;

function recent(venue: 'home' | 'away', goalsFor: number, goalsAgainst: number): TeamRecentMatch {
    counter += 1;
    return {
        fixtureId: counter,
        date: `2026-03-${String(counter).padStart(2, '0')}T12:00:00.000Z`,
        leagueId: 39,
        league: 'Test League',
        opponentId: 900,
        opponent: `Opponent ${counter}`,
        venue,
        goalsFor,
        goalsAgainst,
        result: goalsFor > goalsAgainst ? 'W' : goalsFor < goalsAgainst ? 'L' : 'D',
        score: `${goalsFor}-${goalsAgainst}`,
    };
}

function matchRow(id: string, externalId: string): Row {
    return {
        id,
        external_id: externalId,
        home_team: 'Home FC',
        away_team: 'Away FC',
        league: 'Test League',
        kickoff: '2026-12-09T18:00:00.000Z',
        score: '',
        status: 'Scheduled',
        result: null,
        tier: 'unassigned',
        odds: null,
        trending: false,
        is_history: false,
        match_date: DATE,
        ai_prediction: null,
        details: {},
        home_team_id: 100,
        away_team_id: 200,
        league_id: 39,
    };
}

function draftInput(matchId: string, externalId: string): GoalDraftInput {
    const homeLast5 = [
        recent('home', 1, 0),
        recent('home', 2, 1),
        recent('home', 0, 0),
        recent('home', 3, 1),
        recent('home', 2, 2),
    ];
    const awayLast5 = [
        recent('away', 0, 1),
        recent('away', 1, 1),
        recent('away', 2, 0),
        recent('away', 1, 2),
        recent('away', 1, 1),
    ];
    const model = buildGoalsModel({
        homeTeamId: 100,
        awayTeamId: 200,
        homeMatches: homeLast5,
        awayMatches: awayLast5,
    });
    return {
        matchId,
        externalId,
        homeLast5,
        awayLast5,
        model,
        picks: {
            headline: 'correct_score',
            correctScore: model.picks.correctScore,
            overUnder: model.picks.overUnder,
        },
        ai: null,
    };
}

function baseTables(matches: Row[]): Tables {
    return {
        matches,
        goal_predictions: [],
        analysis_results: [],
        admin_audit_log: [],
    };
}

function rowByExternal(db: ReturnType<typeof createFakeDb>, externalId: string): Row {
    const row = db.rows('matches').find((entry) => entry.external_id === externalId);
    if (!row) throw new Error(`missing match ${externalId}`);
    return row;
}

describe('goals publishing', () => {
    it('publishes exactly one match row with the shared ai_prediction shape', async () => {
        const db = createFakeDb(baseTables([
            matchRow('00000000-0000-4000-8000-000000000001', 'af-101'),
            matchRow('00000000-0000-4000-8000-000000000002', 'af-102'),
        ]));
        const saved = await saveGoalDraft(db.client, draftInput(
            '00000000-0000-4000-8000-000000000001',
            'af-101',
        ));
        const draftRow = db.rows('goal_predictions')[0];
        expect(draftRow.status).toBe('draft');
        expect(draftRow.published_at).toBeNull();

        const result = await publishGoalPrediction(db.client, {
            predictionId: saved.id,
            tier: 'vip',
            headline: 'correct_score',
        });

        expect(result.ok).toBe(true);
        expect(result.status).toBe('published');
        expect(result.tier).toBe('vip');
        expect(result.market).toBe('correct_score');

        const target = rowByExternal(db, 'af-101');
        const untouched = rowByExternal(db, 'af-102');
        expect(target.tier).toBe('vip');
        expect(untouched.tier).toBe('unassigned');
        expect(untouched.ai_prediction).toBeNull();

        const ai = target.ai_prediction as Record<string, unknown>;
        expect(ai.source).toBe('goals-predictor');
        expect(ai.sources).toEqual(['goals-predictor']);
        expect(ai.market).toBe('correct_score');
        expect(ai.pick).toBe(saved.picks.correctScore.pick);
        expect(ai.suggestedBet).toBe(saved.picks.correctScore.pick);
        expect(ai.selection).toBe(saved.picks.correctScore.selection);
        expect(ai.line).toBeNull();
        expect(ai.probability).toBe(saved.picks.correctScore.probability);
        expect(ai.confidence).toBe(saved.picks.correctScore.confidenceScore);
        expect(['low', 'medium', 'high']).toContain(ai.risk as string);
        expect(ai.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        const reasoning = ai.reasoning as string[];
        expect(reasoning).toHaveLength(3);
        expect(reasoning[0]).toContain('last 5 home');
        expect(reasoning[1]).toContain('last 5 away');
        expect(reasoning[2]).toContain('Other market');

        const stored = db.rows('goal_predictions')[0];
        expect(stored.status).toBe('published');
        expect(stored.tier).toBe('vip');
        expect(stored.published_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        const audit = db.rows('admin_audit_log');
        expect(audit.some((entry) => entry.action === 'goals.prediction')).toBe(true);
        expect(audit.some((entry) => entry.action === 'goals.publish')).toBe(true);

        // The grading engine settles the published structured pick.
        const selection = ai.selection as string;
        const [home, away] = selection.split('-').map(Number);
        const graded = gradePickDetailed({
            text: ai.pick as string,
            market: ai.market as string,
            selection,
            line: ai.line as number | null,
            homeName: 'Home FC',
            awayName: 'Away FC',
        }, { home, away });
        expect(graded.outcome).toBe('won');

        // The publishing check counts the row in its tier and as predicted.
        const check = await getPublishingCheck(db.client, { date: DATE });
        expect(check.tiers.vip).toBe(1);
        expect(check.withPrediction.vip).toBe(1);
        expect(check.routeCounts.vip).toBe(1);
    });

    it('asks for confirmation before replacing an existing published pick', async () => {
        const db = createFakeDb(baseTables([
            matchRow('00000000-0000-4000-8000-000000000011', 'af-111'),
        ]));
        const saved = await saveGoalDraft(db.client, draftInput(
            '00000000-0000-4000-8000-000000000011',
            'af-111',
        ));

        const first = await publishGoalPrediction(db.client, {
            predictionId: saved.id,
            tier: 'free',
            headline: 'correct_score',
        });
        expect(first.ok).toBe(true);
        const target = rowByExternal(db, 'af-111');
        const firstAi = target.ai_prediction as Record<string, unknown>;
        expect(firstAi.market).toBe('correct_score');

        const blocked = await publishGoalPrediction(db.client, {
            predictionId: saved.id,
            tier: 'vip',
            headline: 'over_under',
        });
        expect(blocked.ok).toBe(false);
        expect(blocked.status).toBe('needs_confirmation');
        expect(blocked.reason).toContain('Confirm');
        expect(target.tier).toBe('free');
        expect((target.ai_prediction as Record<string, unknown>).market).toBe('correct_score');

        const replaced = await publishGoalPrediction(db.client, {
            predictionId: saved.id,
            tier: 'vip',
            headline: 'over_under',
            replace: true,
        });
        expect(replaced.ok).toBe(true);
        expect(replaced.status).toBe('published');
        expect(target.tier).toBe('vip');
        const replacedAi = target.ai_prediction as Record<string, unknown>;
        expect(replacedAi.market).toBe('total_goals');
        expect(replacedAi.pick).toBe(saved.picks.overUnder.pick);
        expect(replacedAi.suggestedBet).toBe(saved.picks.overUnder.pick);

        // The over/under structured pick is also gradable.
        const selection = replacedAi.selection as 'over' | 'under';
        const line = replacedAi.line as number;
        const total = selection === 'over'
            ? Math.ceil(line + 1)
            : Math.max(0, Math.floor(line - 1));
        const graded = gradePickDetailed({
            text: replacedAi.pick as string,
            market: replacedAi.market as string,
            selection,
            line,
            homeName: 'Home FC',
            awayName: 'Away FC',
        }, { home: total, away: 0 });
        expect(graded.outcome).toBe('won');
    });

    it('reports a failed match update instead of claiming success', async () => {
        const db = createFakeDb(baseTables([
            matchRow('00000000-0000-4000-8000-000000000021', 'af-121'),
        ]));
        const saved = await saveGoalDraft(db.client, draftInput(
            '00000000-0000-4000-8000-000000000021',
            'af-121',
        ));
        db.failOn('matches', 'update', 'check constraint violation');

        const result = await publishGoalPrediction(db.client, {
            predictionId: saved.id,
            tier: 'paid',
            headline: 'correct_score',
        });

        expect(result.ok).toBe(false);
        expect(result.status).toBe('failed');
        expect(result.reason).toContain('check constraint violation');
        expect(rowByExternal(db, 'af-121').tier).toBe('unassigned');
        expect(db.rows('goal_predictions')[0].status).toBe('draft');
    });
});
