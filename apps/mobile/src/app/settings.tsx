import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../context/LanguageContext';
import { useUser } from '../context/UserContext';
import { useDialog } from '../context/DialogContext';
import { Ionicons } from '@expo/vector-icons';
import { accents, type AccentType } from '../theme/colors';
import { controlHeights, radius, spacing, typeScale } from '../theme/scales';
import i18n, { tArray } from '../locales';

const MODE_OPTIONS = [
    { mode: 'light', Icon: 'sunny-outline', labelKey: 'settings.light' as const },
    { mode: 'dark', Icon: 'moon-outline', labelKey: 'settings.dark' as const },
    { mode: 'system', Icon: 'settings-outline', labelKey: 'settings.system' as const },
] as const;

export default function SettingsScreen() {
    const { themeColors, theme, accent, setTheme, setAccent } = useTheme();
    const { locale, setLocale } = useLanguage();
    const { logout } = useUser();
    const { showSignOutConfirm, joinTelegram } = useDialog();
    const insets = useSafeAreaInsets();
    const styles = getStyles();

    const languages = tArray<{ code: string; name: string }>('settings.languages');

    return (
        <ScrollView
            style={[styles.container, { backgroundColor: themeColors.background }]}
            contentContainerStyle={{ paddingTop: insets.top }}
        >
            <View style={styles.header}>
                <Ionicons name="settings-outline" size={22} color={themeColors.onSurface} />
                <Text style={[styles.title, { color: themeColors.onSurface }]}>{i18n.t('settings.title')}</Text>
            </View>

            {/* Theme */}
            <View style={[styles.section, { backgroundColor: themeColors.surfaceAlt }]}>
                <View style={styles.sectionHeader}>
                    <Ionicons name="moon-outline" size={18} color={themeColors.accent} />
                    <Text style={[styles.sectionTitle, { color: themeColors.onSurface }]}>{i18n.t('settings.theme')}</Text>
                </View>

                <Text style={[styles.rowLabel, { color: themeColors.textSecondary }]}>{i18n.t('settings.mode')}</Text>
                <View style={styles.themeOptions}>
                    {MODE_OPTIONS.map(({ mode, Icon, labelKey }) => {
                        const isSelected = theme === mode;
                        return (
                            <TouchableOpacity
                                key={mode}
                                testID={`settings-mode-${mode}`}
                                style={[
                                    styles.themeBtn,
                                    { borderColor: isSelected ? themeColors.accent : themeColors.border },
                                    isSelected && { backgroundColor: themeColors.accent },
                                ]}
                                onPress={() => setTheme(mode)}
                                accessibilityRole="button"
                                accessibilityState={{ selected: isSelected }}
                            >
                                <Ionicons name={Icon} size={18} color={isSelected ? themeColors.onAccent : themeColors.textSecondary} />
                                <Text style={[styles.themeBtnText, { color: isSelected ? themeColors.onAccent : themeColors.textSecondary }]}>
                                    {i18n.t(labelKey)}
                                </Text>
                            </TouchableOpacity>
                        );
                    })}
                </View>

                <Text style={[styles.rowLabel, { color: themeColors.textSecondary, marginTop: spacing.md }]}>{i18n.t('settings.accent')}</Text>
                <View style={styles.accentDots}>
                    {(Object.keys(accents) as AccentType[]).map((key) => (
                        <TouchableOpacity
                            key={key}
                            testID={`settings-accent-${key}`}
                            accessibilityLabel={accents[key].label}
                            accessibilityRole="button"
                            accessibilityState={{ selected: accent === key }}
                            style={[
                                styles.accentDot,
                                { backgroundColor: accents[key].accent },
                                accent === key && { borderColor: themeColors.onSurface, borderWidth: 2 },
                            ]}
                            onPress={() => setAccent(key)}
                        />
                    ))}
                </View>
            </View>

            {/* Language */}
            <View style={[styles.section, { backgroundColor: themeColors.surfaceAlt }]}>
                <View style={styles.sectionHeader}>
                    <Ionicons name="globe-outline" size={18} color={themeColors.accent} />
                    <Text style={[styles.sectionTitle, { color: themeColors.onSurface }]}>{i18n.t('settings.language')}</Text>
                </View>
                <View style={styles.langList}>
                    {languages.map((lang) => {
                        const isSelected = locale === lang.code;
                        return (
                            <TouchableOpacity
                                key={lang.code}
                                testID={`settings-language-${lang.code}`}
                                style={[
                                    styles.langOption,
                                    {
                                        borderColor: isSelected ? themeColors.accent : themeColors.border,
                                        backgroundColor: isSelected ? themeColors.accent : themeColors.surfaceAlt,
                                    },
                                ]}
                                onPress={() => {
                                    setLocale(lang.code);
                                }}
                                accessibilityRole="button"
                                accessibilityState={{ selected: isSelected }}
                            >
                                <Text
                                    style={[
                                        styles.langText,
                                        { color: isSelected ? themeColors.onAccent : themeColors.textSecondary },
                                    ]}
                                >
                                    {lang.name}
                                </Text>
                            </TouchableOpacity>
                        );
                    })}
                </View>
            </View>

            {/* Telegram invite */}
            <TouchableOpacity
                testID="settings-telegram"
                style={[
                    styles.section,
                    styles.telegramBtn,
                    { backgroundColor: themeColors.surfaceAlt, borderColor: themeColors.border },
                ]}
                onPress={() => void joinTelegram()}
                accessibilityRole="link"
                accessibilityLabel={i18n.t('settings.telegram')}
                activeOpacity={0.7}
            >
                <Ionicons name="send-outline" size={18} color={themeColors.accent} />
                <Text style={[styles.btnText, { color: themeColors.onSurface }]}>{i18n.t('settings.telegram')}</Text>
            </TouchableOpacity>

            {/* Sign out — outlined so it looks tappable */}
            <TouchableOpacity
                testID="settings-signout"
                style={[
                    styles.signOutBtn,
                    { borderColor: themeColors.accent, backgroundColor: themeColors.surfaceAlt },
                ]}
                onPress={() => showSignOutConfirm(() => void logout())}
                accessibilityRole="button"
                accessibilityLabel={i18n.t('settings.signOut')}
                activeOpacity={0.7}
            >
                <Ionicons name="log-out-outline" size={18} color={themeColors.accent} />
                <Text style={[styles.btnText, { color: themeColors.accent }]}>{i18n.t('settings.signOut')}</Text>
            </TouchableOpacity>
        </ScrollView>
    );
}

const getStyles = () => StyleSheet.create({
    container: {
        flex: 1,
        padding: spacing.lg,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        marginBottom: spacing.lg,
        marginTop: spacing.sm,
    },
    title: {
        fontSize: typeScale.number,
        fontWeight: 'bold',
    },
    section: {
        padding: 14,
        borderRadius: radius.card,
        marginBottom: spacing.md,
    },
    sectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.sm,
        marginBottom: spacing.md,
    },
    sectionTitle: {
        fontSize: typeScale.section - 1,
        fontWeight: '600',
    },
    rowLabel: {
        fontSize: typeScale.secondary,
        fontWeight: '600',
        marginBottom: 6,
    },
    themeOptions: {
        flexDirection: 'row',
        gap: spacing.sm,
    },
    themeBtn: {
        flex: 1,
        minHeight: controlHeights.mode,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: spacing.sm,
        borderWidth: 1,
        borderRadius: radius.control,
        gap: spacing.xs,
    },
    themeBtnText: {
        fontSize: typeScale.secondary,
        fontWeight: '600',
    },
    accentDots: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    accentDot: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    langList: {
        gap: spacing.sm,
    },
    langOption: {
        minHeight: controlHeights.language,
        justifyContent: 'center',
        paddingVertical: spacing.sm,
        paddingHorizontal: spacing.md,
        borderWidth: 1,
        borderRadius: radius.chip,
    },
    langText: {
        fontSize: typeScale.base,
        fontWeight: '500',
    },
    telegramBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.sm,
        minHeight: controlHeights.row,
        borderWidth: 1,
        marginBottom: 0,
    },
    signOutBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: spacing.sm,
        padding: spacing.md,
        borderRadius: radius.control,
        borderWidth: 1,
        marginTop: spacing.md,
        minHeight: controlHeights.row,
    },
    btnText: {
        fontSize: typeScale.base,
        fontWeight: '600',
    },
});
