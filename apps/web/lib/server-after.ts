/** Single import point for Next's after() so tests can replace the scheduler
 * without mocking the whole next/server module. */
export { after } from 'next/server';
