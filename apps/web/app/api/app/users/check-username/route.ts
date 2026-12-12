import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { checkUsername } from '@/lib/db/users';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
    triggerDueEmailsIfDue();
    const { searchParams } = new URL(request.url);
    const username = searchParams.get('username');
    if (username === null) {
        return NextResponse.json({ error: 'username is required' }, { status: 400 });
    }
    const deviceId = searchParams.get('deviceId') ?? undefined;

    const db = createDb();
    if (!db) return NextResponse.json({ available: false });

    try {
        return NextResponse.json(await checkUsername(db, username, deviceId));
    } catch (error) {
        console.error('[API App Users CheckUsername] Error:', error);
        return NextResponse.json({ error: 'Failed to check username' }, { status: 500 });
    }
}
