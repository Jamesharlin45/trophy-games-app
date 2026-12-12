/**
 * Android release hardening tests.
 *
 * Google Play rejects release bundles whose DEX score is too low, so the
 * release build must keep R8 minification, resource shrinking and ProGuard
 * optimization enabled. These tests guard the app config, the
 * `withProguardOptimize` config plugin and the ProGuard keep rules.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const APP_JSON = path.join(ROOT, 'apps/mobile/app.json');
const GENERATED_PROGUARD_RULES = path.join(
    ROOT,
    'apps/mobile/android/app/proguard-rules.pro'
);

const PLAIN_PROGUARD = 'getDefaultProguardFile("proguard-android.txt")';
const OPTIMIZED_PROGUARD =
    'getDefaultProguardFile("proguard-android-optimize.txt")';

interface BuildPropertiesOptions {
    android?: {
        enableMinifyInReleaseBuilds?: boolean;
        enableShrinkResourcesInReleaseBuilds?: boolean;
        extraProguardRules?: string;
    };
}

type PluginEntry = string | [string, BuildPropertiesOptions];

interface AppJson {
    expo: {
        plugins?: PluginEntry[];
    };
}

interface ProguardPlugin {
    (config: unknown): unknown;
    replaceProguardFile: (contents: string) => string;
}

const withProguardOptimize = require(
    '../plugins/withProguardOptimize'
) as ProguardPlugin;

const SAMPLE_GRADLE = `android {
    buildTypes {
        release {
            minifyEnabled enableMinifyInReleaseBuilds
            proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"
        }
    }
}
`;

const FORBIDDEN_DIRECTIVES = [
    '-dontobfuscate',
    '-dontshrink',
    '-dontoptimize',
    '-ignorewarnings',
];

const FORBIDDEN_PACKAGE_KEEPS = [
    /-keep\s+class\s+com\.\*\*/,
    /-keep\s+class\s+expo\.\*\*/,
];

function readAppJson(): AppJson {
    return JSON.parse(fs.readFileSync(APP_JSON, 'utf8')) as AppJson;
}

function buildPropertiesOptions(): BuildPropertiesOptions {
    const plugins = readAppJson().expo.plugins ?? [];
    for (const entry of plugins) {
        if (Array.isArray(entry) && entry[0] === 'expo-build-properties') {
            return entry[1];
        }
    }
    throw new Error('expo-build-properties is not registered in app.json');
}

function assertNoForbiddenRules(rules: string): void {
    for (const directive of FORBIDDEN_DIRECTIVES) {
        expect(rules).not.toContain(directive);
    }
    for (const pattern of FORBIDDEN_PACKAGE_KEEPS) {
        expect(rules).not.toMatch(pattern);
    }
}

describe('Android release R8 configuration', () => {
    it('enables minification and resource shrinking in app.json', () => {
        const { android } = buildPropertiesOptions();
        expect(android?.enableMinifyInReleaseBuilds).toBe(true);
        expect(android?.enableShrinkResourcesInReleaseBuilds).toBe(true);
    });
});

describe('withProguardOptimize config plugin', () => {
    it('is registered in app.json', () => {
        const plugins = readAppJson().expo.plugins ?? [];
        expect(plugins).toContain('./plugins/withProguardOptimize');
    });

    it('switches the release build to the optimizing ProGuard defaults', () => {
        const output = withProguardOptimize.replaceProguardFile(SAMPLE_GRADLE);

        expect(output).toContain(OPTIMIZED_PROGUARD);
        expect(output).not.toContain(PLAIN_PROGUARD);
        expect(output.match(/proguard-android-optimize\.txt/g)).toHaveLength(1);
    });

    it('is idempotent when run twice', () => {
        const once = withProguardOptimize.replaceProguardFile(SAMPLE_GRADLE);
        const twice = withProguardOptimize.replaceProguardFile(once);

        expect(twice).toBe(once);
    });

    it('throws a clear error when neither ProGuard default is present', () => {
        expect(() =>
            withProguardOptimize.replaceProguardFile('android { }\n')
        ).toThrow(/could not find/i);
    });
});

describe('ProGuard keep rules', () => {
    it('adds no forbidden score-destroying rules', () => {
        const rules = buildPropertiesOptions().android?.extraProguardRules ?? '';
        assertNoForbiddenRules(rules);
    });

    it('keeps the documented Nitro runtime used by react-native-iap', () => {
        const rules = buildPropertiesOptions().android?.extraProguardRules ?? '';
        expect(rules).toContain('-keep class com.margelo.nitro.** { *; }');
    });

    it('has no forbidden rules in a generated proguard-rules.pro', () => {
        if (!fs.existsSync(GENERATED_PROGUARD_RULES)) {
            return;
        }
        assertNoForbiddenRules(
            fs.readFileSync(GENERATED_PROGUARD_RULES, 'utf8')
        );
    });
});
