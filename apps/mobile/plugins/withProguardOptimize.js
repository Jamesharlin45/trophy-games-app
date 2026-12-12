'use strict';

/**
 * Expo config plugin that switches the Android release build from the plain
 * `proguard-android.txt` defaults to `proguard-android-optimize.txt`.
 *
 * The plain defaults contain `-dontoptimize`, which keeps R8 from optimizing
 * release code and leaves Google Play's optimization score near zero. The
 * optimizing file enables the same shrinking/obfuscation rules plus R8's
 * optimization pass.
 *
 * The plugin is idempotent: re-running prebuild on an already-optimized
 * `android/app/build.gradle` is a no-op. If neither file reference is found it
 * throws instead of silently leaving the build unoptimized.
 */

const { withAppBuildGradle } = require('expo/config-plugins');

const PLAIN_PROGUARD_FILE =
    'getDefaultProguardFile("proguard-android.txt")';
const OPTIMIZED_PROGUARD_FILE =
    'getDefaultProguardFile("proguard-android-optimize.txt")';

/**
 * Replace the default ProGuard file reference in a Gradle script.
 *
 * @param {string} contents `android/app/build.gradle` contents.
 * @returns {string} The rewritten contents.
 */
function replaceProguardFile(contents) {
    const hasPlain = contents.includes(PLAIN_PROGUARD_FILE);
    const hasOptimized = contents.includes(OPTIMIZED_PROGUARD_FILE);

    if (!hasPlain && !hasOptimized) {
        throw new Error(
            '[withProguardOptimize] Could not find ' +
                `\`${PLAIN_PROGUARD_FILE}\` or \`${OPTIMIZED_PROGUARD_FILE}\` ` +
                'in android/app/build.gradle. The Android template changed; ' +
                'update apps/mobile/plugins/withProguardOptimize.js so the ' +
                'release build still uses the optimizing ProGuard defaults.'
        );
    }

    // Already optimized (idempotent re-run): leave the file untouched.
    if (!hasPlain) {
        return contents;
    }

    return contents.split(PLAIN_PROGUARD_FILE).join(OPTIMIZED_PROGUARD_FILE);
}

/**
 * @param {import('expo/config').ExpoConfig} config
 * @returns {import('expo/config').ExpoConfig}
 */
function withProguardOptimize(config) {
    return withAppBuildGradle(config, (modConfig) => {
        modConfig.modResults.contents = replaceProguardFile(
            modConfig.modResults.contents
        );
        return modConfig;
    });
}

module.exports = withProguardOptimize;
module.exports.replaceProguardFile = replaceProguardFile;
