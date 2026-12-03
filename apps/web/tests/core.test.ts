import { describe, expect, it } from 'bun:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CleanupRequestError, deleteOldMatches } from '../lib/db/cleanup';
import { isAcceptedByProvider, sendMail, type MailInfo, type MailOptions } from '../lib/mailer';
import {
    findUniqueFixtureLink,
    localDayBounds,
    localDayOf,
    normalizeTeamName,
    parseTimezoneOffset,
} from '../lib/match-utils';

/** A thenable stand-in for a PostgREST select that returns no rows. Cleanup
 * guard tests never reach a delete, so only select() is needed. */
function emptyDb(): SupabaseClient {
    const query: Record<string, () => unknown> = {};
    query.select = () => query;
    query.order = () => query;
    query.range = () => Promise.resolve({ data: [], error: null });
    return { from: () => query } as unknown as SupabaseClient;
}

async function expectCleanupError(input: Parameters<typeof deleteOldMatches>[1], status: number): Promise<void> {
    try {
        await deleteOldMatches(emptyDb(), input);
        throw new Error('Expected cleanup to be rejected');
    } catch (error) {
        expect(error instanceof CleanupRequestError).toBeTruthy();
        expect((error as CleanupRequestError).status).toBe(status);
    }
}

describe('cleanup guard', () => {
    const before = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    it('rejects today, future dates and invalid modes', async () => {
        const today = new Date().toISOString().slice(0, 10);
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        await expectCleanupError({ mode: 'before_date', date: today, scopes: ['unpublished'], dryRun: true }, 400);
        await expectCleanupError({ mode: 'on_date', date: tomorrow, scopes: ['unpublished'], dryRun: true }, 400);
        await expectCleanupError({ mode: 'on_date', date: 'not-a-date', scopes: ['unpublished'], dryRun: true }, 400);
    });

    it('requires the typed DELETE confirmation', async () => {
        await expectCleanupError(
            { mode: 'before_date', date: before, scopes: ['unpublished'], dryRun: false, confirm: 'delete', expectedCount: 0 },
            400,
        );
    });

    it('rejects a stale expectedCount with 409', async () => {
        await expectCleanupError(
            { mode: 'before_date', date: before, scopes: ['unpublished'], dryRun: false, confirm: 'DELETE', expectedCount: 1 },
            409,
        );
    });

    it('permits a real run when the fresh preview count matches', async () => {
        const result = await deleteOldMatches(emptyDb(), {
            mode: 'before_date',
            date: before,
            scopes: ['unpublished'],
            dryRun: false,
            confirm: 'DELETE',
            expectedCount: 0,
        });
        expect(result.deleted).toBe(0);
        expect(result.dryRun).toBe(false);
    });
});

describe('strict mailer acceptance', () => {
    const info = (overrides: Partial<MailInfo>): MailInfo => ({
        accepted: ['Buyer@Example.com'],
        rejected: [],
        ...overrides,
    });

    it('accepts only the exact recipient with no rejections', () => {
        expect(isAcceptedByProvider(info({}), ' buyer@example.com ')).toBeTruthy();
        expect(isAcceptedByProvider(info({ accepted: ['other@example.com'] }), 'buyer@example.com')).toBeFalsy();
        expect(isAcceptedByProvider(info({ rejected: ['buyer@example.com'] }), 'buyer@example.com')).toBeFalsy();
        expect(isAcceptedByProvider(info({ accepted: [], rejected: [] }), '')).toBeFalsy();
    });

    it('does not report success when the provider rejected the recipient', async () => {
        const previous = {
            SMTP_HOST: process.env.SMTP_HOST,
            SMTP_PORT: process.env.SMTP_PORT,
            SMTP_USER: process.env.SMTP_USER,
            SMTP_PASS: process.env.SMTP_PASS,
            MAIL_FROM: process.env.MAIL_FROM,
        };
        Object.assign(process.env, {
            SMTP_HOST: 'smtp.example.com',
            SMTP_PORT: '587',
            SMTP_USER: 'sender@example.com',
            SMTP_PASS: 'test-only-value',
            MAIL_FROM: 'sender@example.com',
        });
        try {
            const rejected = await sendMail(
                { to: 'buyer@example.com', subject: 'Test', text: 'Test' },
                {
                    transporterFactory: () => ({
                        verify: async () => undefined,
                        sendMail: async (_options: MailOptions) => info({
                            accepted: [],
                            rejected: ['buyer@example.com'],
                            response: '550 rejected',
                            messageId: 'ignored',
                        }),
                    }),
                },
            );
            expect(rejected.ok).toBeFalsy();

            const accepted = await sendMail(
                { to: 'buyer@example.com', subject: 'Test', text: 'Test' },
                {
                    transporterFactory: () => ({
                        verify: async () => undefined,
                        sendMail: async (_options: MailOptions) => info({ messageId: 'id-1', response: '250 ok' }),
                    }),
                },
            );
            expect(accepted.ok).toBeTruthy();
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });
});

describe('phone-local history day', () => {
    it('uses getTimezoneOffset semantics for day bounds', () => {
        expect(parseTimezoneOffset('-120')).toBe(-120);
        expect(parseTimezoneOffset('not-a-number')).toBeNull();
        expect(localDayOf('2026-11-30T23:30:00Z', -120)).toBe('2026-12-01');
        const bounds = localDayBounds('2026-12-01', -120);
        expect(bounds?.start).toBe('2026-11-30T22:00:00.000Z');
        expect(bounds?.end).toBe('2026-12-01T22:00:00.000Z');
    });
});

describe('fixture name linking', () => {
    const kickoff = '2026-11-30T18:00:00Z';

    it('normalises accents and club suffixes', () => {
        expect(normalizeTeamName('Atlético Madrid FC')).toBe('atletico madrid');
    });

    it('links exactly one fixture and rejects ambiguous matches', () => {
        const match = {
            id: 'manual-1',
            matchDate: '2026-11-30',
            kickoff,
            homeTeam: 'Atletico Madrid FC',
            awayTeam: 'Sevilla',
        };
        const fixtures = [
            { id: 10, date: kickoff, homeTeam: 'Atlético Madrid', awayTeam: 'Sevilla FC' },
            { id: 11, date: kickoff, homeTeam: 'Other Club', awayTeam: 'Team' },
        ];
        expect(findUniqueFixtureLink(match, fixtures, ['2026-11-30', '2026-12-01'])?.fixtureId).toBe(10);
        const ambiguous = [
            { id: 10, date: kickoff, homeTeam: 'Atletico Madrid', awayTeam: 'Sevilla' },
            { id: 12, date: '2026-11-30T19:00:00Z', homeTeam: 'Atletico Madrid', awayTeam: 'Sevilla' },
        ];
        expect(findUniqueFixtureLink(match, ambiguous, ['2026-11-30'])).toBeNull();
    });
});
