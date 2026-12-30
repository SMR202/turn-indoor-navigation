import { router } from 'expo-router';
import { useState } from 'react';
import { TextInput, View } from 'react-native';
import { redeemSetupCode } from '../lib/api';
import { useTheme } from '../theme';
import { Button, T } from './ui';

/** Typing the code shown in TURN Studio lets this phone set up that venue's beacons. */
export function SetupCode() {
  const { c } = useTheme();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const redeem = async () => {
    setBusy(true);
    setError(null);
    const r = await redeemSetupCode(code);
    setBusy(false);
    if ('error' in r) setError(r.error);
    else
      router.replace({ pathname: '/beacons/[id]', params: { id: r.venueId } });
  };
  return (
    <View style={{ padding: 16, gap: 10 }}>
      <T v="callout" weight="600">
        Setup code
      </T>
      <T v="caption" color={c.textMuted}>
        From TURN Studio, in the venue’s Beacons tab. It lets this phone place
        and calibrate the beacons of that venue for everyone.
      </T>
      <TextInput
        value={code}
        onChangeText={setCode}
        placeholder="ABCD 2345"
        placeholderTextColor={c.textSubtle}
        autoCapitalize="characters"
        autoCorrect={false}
        maxLength={12}
        accessibilityLabel="Setup code"
        style={{
          height: 48,
          borderRadius: 12,
          paddingHorizontal: 14,
          backgroundColor: c.sunken,
          color: c.text,
          fontSize: 18,
          letterSpacing: 2,
        }}
      />
      {error && (
        <T v="caption" color={c.danger}>
          {error}
        </T>
      )}
      <Button
        label={busy ? 'Checking…' : 'Set up this venue'}
        onPress={() => {
          if (!busy && code.trim().length >= 8) void redeem();
        }}
      />
    </View>
  );
}
