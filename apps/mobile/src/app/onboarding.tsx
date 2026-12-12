import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, KeyboardAvoidingView, Platform, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { User } from 'lucide-react-native';
import { useTheme } from '../context/ThemeContext';
import { useUser } from '../context/UserContext';
import { useDialog } from '../context/DialogContext';
import { api } from '../api/client';
import { getDeviceId } from '../utils/deviceId';
import i18n from '../locales';

type ThemeColors = ReturnType<typeof useTheme>['themeColors'];

export default function OnboardingScreen() {
  const { themeColors } = useTheme();
  const { setUsername: setContextUsername } = useUser();
  const { requestSubscription } = useDialog();
  const styles = useMemo(() => createStyles(themeColors), [themeColors]);

  const [username, setUsername] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [availability, setAvailability] = useState<{ available: boolean; ownedByDevice?: boolean } | undefined>(undefined);

  // The availability check is device-aware: a username owned by this device is
  // available again after logout (it must never look like a collision).
  useEffect(() => {
    let cancelled = false;
    void getDeviceId()
      .then((id) => {
        if (!cancelled) setDeviceId(id);
      })
      .catch(() => {
        // The register call reports the real error if the id is unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced username availability lookup (was a live Convex query).
  useEffect(() => {
    const trimmed = username.trim();
    if (trimmed.length < 3 || !deviceId) {
      setAvailability(undefined);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      api.users
        .checkUsername(trimmed, deviceId)
        .then((result) => {
          if (!cancelled) setAvailability(result);
        })
        .catch(() => {
          if (!cancelled) setAvailability(undefined);
        });
    }, 400);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [username, deviceId]);

  const handleContinue = async () => {
    const trimmed = username.trim();
    if (trimmed.length < 3) {
      setError(i18n.t('onboarding.errorMinLength'));
      return;
    }

    if (availability?.available === false) {
      setError(i18n.t('onboarding.errorTaken'));
      return;
    }

    try {
      setLoading(true);
      setError('');

      const deviceId = await getDeviceId();
      const result = await api.users.register(trimmed, deviceId);

      if (result.success) {
        // Keep the context in sync (the old code only wrote AsyncStorage, so
        // the app never knew the username had been chosen).
        setContextUsername(trimmed);
        router.replace('/(tabs)');
        requestSubscription(trimmed);
      } else {
        const reason = result.reason ?? '';
        if (reason === 'Username already taken by another device') {
          setError(i18n.t('onboarding.errorTakenOtherDevice'));
        } else if (reason === 'This device is already linked to a different username') {
          setError(i18n.t('onboarding.errorDifferentUsername'));
        } else {
          setError(reason || i18n.t('onboarding.errorTaken'));
        }
      }
    } catch {
      setError(i18n.t('onboarding.errorNetwork'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} edges={['top', 'left', 'right']}>
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <View style={styles.content}>
        <View style={styles.iconContainer}>
          <User size={48} color={themeColors.accent} />
        </View>

        <Text style={styles.title}>{i18n.t('onboarding.title')}</Text>
        <Text style={styles.subtitle}>{i18n.t('onboarding.subtitle')}</Text>

        <View style={styles.inputContainer}>
          <TextInput
            style={styles.input}
            placeholder={i18n.t('onboarding.usernamePlaceholder')}
            placeholderTextColor={themeColors.mutedText}
            value={username}
            onChangeText={(t) => { setUsername(t); setError(''); }}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={20}
          />
          {username.length >= 3 && availability !== undefined && (
            <Text style={[styles.availability, { color: availability.available ? themeColors.accent : themeColors.danger }]}>
              {availability.available ? i18n.t('onboarding.available') : i18n.t('onboarding.taken')}
            </Text>
          )}
        </View>

        {error ? <Text style={styles.errorText}>{error}</Text> : null}

        <TouchableOpacity
          style={[
            styles.button,
            (username.trim().length < 3 || availability?.available === false) && styles.buttonDisabled
          ]}
          onPress={handleContinue}
          disabled={loading || username.trim().length < 3 || availability?.available === false}
        >
          {loading ? (
            <ActivityIndicator color={themeColors.background} />
          ) : (
            <Text style={styles.buttonText}>{i18n.t('onboarding.continue')}</Text>
          )}
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function createStyles(themeColors: ThemeColors) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: themeColors.background,
    },
    content: {
      flex: 1,
      justifyContent: 'center',
      padding: 24,
    },
    iconContainer: {
      width: 80,
      height: 80,
      borderRadius: 40,
      backgroundColor: themeColors.surfaceElevated,
      justifyContent: 'center',
      alignItems: 'center',
      alignSelf: 'center',
      marginBottom: 32,
      borderWidth: 1,
      borderColor: themeColors.border,
    },
    title: {
      fontSize: 28,
      fontWeight: '700',
      color: themeColors.text,
      textAlign: 'center',
      marginBottom: 12,
    },
    subtitle: {
      fontSize: 15,
      color: themeColors.mutedText,
      textAlign: 'center',
      marginBottom: 48,
      lineHeight: 22,
    },
    inputContainer: {
      marginBottom: 24,
    },
    input: {
      backgroundColor: themeColors.surface,
      borderWidth: 1,
      borderColor: themeColors.border,
      borderRadius: 16,
      padding: 16,
      fontSize: 16,
      color: themeColors.text,
    },
    availability: {
      position: 'absolute',
      right: 16,
      top: 18,
      fontSize: 12,
      fontWeight: '600',
    },
    errorText: {
      color: themeColors.danger,
      textAlign: 'center',
      marginBottom: 16,
      fontSize: 14,
    },
    button: {
      backgroundColor: themeColors.accent,
      padding: 16,
      borderRadius: 16,
      alignItems: 'center',
      shadowColor: themeColors.accent,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.3,
      shadowRadius: 12,
      elevation: 4,
    },
    buttonDisabled: {
      backgroundColor: themeColors.surfaceElevated,
      shadowOpacity: 0,
      elevation: 0,
    },
    buttonText: {
      color: themeColors.background,
      fontSize: 16,
      fontWeight: '700',
      letterSpacing: 0.5,
    },
  });
}
