/** Minimal ambient declarations for bun:test. The repo deliberately does not
 * install @types/bun; these cover the small API surface used by tests. */
declare module 'bun:test' {
    export interface Expectation {
        toBe(expected: unknown): void;
        toEqual(expected: unknown): void;
        toBeNull(): void;
        toBeTruthy(): void;
        toBeFalsy(): void;
        toBeDefined(): void;
        toBeCloseTo(expected: number, numDigits?: number): void;
        toBeGreaterThan(expected: number | bigint): void;
        toBeGreaterThanOrEqual(expected: number | bigint): void;
        toBeLessThan(expected: number | bigint): void;
        toBeLessThanOrEqual(expected: number | bigint): void;
        toMatch(expected: string | RegExp): void;
        toContain(expected: unknown): void;
        toHaveLength(length: number): void;
        toMatchObject(expected: object): void;
        toThrow(expected?: unknown): void;
        rejects: Omit<Expectation, 'not' | 'rejects'>;
        not: Omit<Expectation, 'not'>;
    }

    export function describe(name: string, fn: () => void): void;
    export function it(name: string, fn: () => void | Promise<void>): void;
    export const test: typeof it;
    export function expect(value: unknown): Expectation;
    export function beforeEach(fn: () => void | Promise<void>): void;
    export function afterEach(fn: () => void | Promise<void>): void;
}
