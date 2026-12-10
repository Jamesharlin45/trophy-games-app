import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const HOST = 'v3.football.api-sports.io';
const ROOT = join(import.meta.dir, '..');

function sourceFiles(directory: string): string[] {
    const entries = readdirSync(directory, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.next') continue;
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...sourceFiles(fullPath));
        } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs)$/.test(entry.name)) {
            files.push(fullPath);
        }
    }
    return files;
}

describe('API-Football host guard', () => {
    it('is referenced only by the central gateway', () => {
        const allowed = join('lib', 'api-football-hub.ts');
        const offenders: string[] = [];

        for (const directory of ['app', 'components', 'lib']) {
            for (const file of sourceFiles(join(ROOT, directory))) {
                const path = relative(ROOT, file);
                if (path === allowed) continue;
                if (readFileSync(file, 'utf8').includes(HOST)) offenders.push(path);
            }
        }

        expect(offenders).toEqual([]);
    });
});
