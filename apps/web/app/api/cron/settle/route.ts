import { createCronSettleHandler } from '@/lib/cron-settle';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = createCronSettleHandler();
