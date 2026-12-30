import Constants from 'expo-constants';
import { router } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Linking, ScrollView, Switch, View } from 'react-native';
import { hapticsAvailable, voiceAvailable } from '../lib/feedback';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { apiBase } from '../lib/api';
import { capabilityNotes } from '@turn/positioning-runtime';
import { deviceModel } from '../lib/device-profile';
import { useCapabilities, usePerformance } from '../lib/performance';
import { describeReading, lastReading } from '../lib/smoothness';
import { Icon } from '../components/icon';
import { Divider, IconButton, T, Tap } from '../components/ui';
import { SetupCode } from '../components/setup-code';
import { WalkLogsRows } from '../components/walk-logs';
import { walkLogsEnabled } from '../lib/walk-logs';
import { usePrefs, useTheme } from '../theme';

export default function Settings() {
  const { c } = useTheme();
  const { prefs, setPrefs } = usePrefs();
  const insets = useSafeAreaInsets();
  const performance = usePerformance(prefs.simpleMap);
  const capabilities = useCapabilities();
  const [reading] = useState(lastReading);
  const tierName = {
    full: 'Full detail',
    balanced: 'Balanced',
    light: 'Light: flat map, lighter positioning',
  }[performance.tier];
  const sensors = capabilities
    ? [
        capabilities.motion ? 'motion' : null,
        capabilities.gyroscope ? 'gyroscope' : null,
        capabilities.compass ? 'compass' : null,
        capabilities.barometer ? 'pressure' : null,
      ].filter(Boolean)
    : [];
  return (
    <View role="main" style={{ flex: 1, backgroundColor: c.background }}>
      <View
        style={{
          paddingTop: insets.top + 8,
          paddingHorizontal: 20,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <T v="title">Settings</T>
        <IconButton
          icon="close"
          label="Close"
          tone="sunken"
          size={38}
          onPress={() => router.back()}
        />
      </View>
      <ScrollView
        contentContainerStyle={{
          padding: 20,
          paddingBottom: insets.bottom + 40,
          gap: 22,
        }}
      >
        <Group title="Appearance">
          <View
            style={{
              flexDirection: 'row',
              padding: 4,
              gap: 4,
              backgroundColor: c.sunken,
              borderRadius: 14,
              margin: 12,
            }}
          >
            {(['system', 'light', 'dark'] as const).map((t) => (
              <Tap
                key={t}
                onPress={() => setPrefs({ theme: t })}
                style={{
                  flex: 1,
                  height: 38,
                  borderRadius: 11,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor:
                    prefs.theme === t ? c.surface : 'transparent',
                }}
              >
                <T
                  v="caption"
                  weight="600"
                  color={prefs.theme === t ? c.text : c.textMuted}
                >
                  {t === 'system'
                    ? 'Automatic'
                    : t === 'light'
                      ? 'Light'
                      : 'Dark'}
                </T>
              </Tap>
            ))}
          </View>
        </Group>
        <Group title="Routes">
          <Row
            icon="accessible"
            title="Step-free routes"
            detail="Avoid stairs and escalators where the venue marks a step-free path."
            value={prefs.stepFree}
            onChange={(v) => setPrefs({ stepFree: v })}
          />
          <Divider inset={56} />
          <Row
            icon="volume"
            title="Spoken directions"
            detail={
              voiceAvailable
                ? 'Turns, floor changes and arrival are read out while you navigate.'
                : 'Needs the latest TURN app build on this phone.'
            }
            value={prefs.voice}
            onChange={(v) => setPrefs({ voice: v })}
          />
          <Divider inset={56} />
          <Row
            icon="vibrate"
            title="Vibration cues"
            detail={
              hapticsAvailable
                ? 'A tap for turns, a buzz on arrival and when the route changes.'
                : 'Needs the latest TURN app build on this phone.'
            }
            value={prefs.haptics}
            onChange={(v) => setPrefs({ haptics: v })}
          />
        </Group>
        <Group title="This phone">
          <Info
            icon="sliders"
            title={
              deviceModel === 'unknown'
                ? tierName
                : `${deviceModel}, ${tierName}`
            }
            detail={
              capabilities
                ? `Sensors: ${sensors.length ? sensors.join(', ') : 'none found'}.${
                    performance.frameMs
                      ? ` Draws ${Math.round(1000 / performance.frameMs)} frames a second.`
                      : ''
                  }`
                : 'Checking sensors…'
            }
          />
          {capabilities &&
            capabilityNotes(capabilities).map((note) => (
              <View key={note}>
                <Divider inset={56} />
                <Info
                  icon="info"
                  title="Works differently here"
                  detail={note}
                />
              </View>
            ))}
          <Divider inset={56} />
          <Row
            icon="plus"
            title="Zoom buttons"
            detail="Adds + and - to the map, so it can be zoomed with one tap. Always on with a screen reader."
            value={prefs.zoomButtons}
            onChange={(v) => setPrefs({ zoomButtons: v })}
          />
          <Divider inset={56} />
          <Row
            icon="layers"
            title="Simple map"
            detail="Always the flat map and lighter positioning. Saves battery; TURN chooses this by itself on phones that need it."
            value={prefs.simpleMap}
            onChange={(v) => setPrefs({ simpleMap: v })}
          />
          <Divider inset={56} />
          <Row
            icon="sliders"
            title="Smoothness meter"
            detail="A small line at the top of a venue: frames a second, the share of slow frames and the time positioning takes. For comparing phones and app versions."
            value={prefs.smoothnessMeter}
            onChange={(v) => setPrefs({ smoothnessMeter: v })}
          />
          {prefs.smoothnessMeter && reading && (
            <>
              <Divider inset={56} />
              <Info
                icon="info"
                title={`Last venue visit, ${new Date(reading.at).toLocaleString()}`}
                detail={describeReading(reading)}
              />
            </>
          )}
        </Group>
        <Group title="Offers">
          <Row
            icon="bag"
            title="Offers and tips nearby"
            detail="A small card when you are near a place with an offer. Decided on this phone: your position is not sent to the venue."
            value={prefs.offers}
            onChange={(v) => setPrefs({ offers: v })}
          />
        </Group>
        <Group title="Venue staff">
          <Row
            icon="beacon"
            title="Venue setup tools"
            detail="Shows beacon setup and beacon tests inside a venue. For the people who install and maintain it."
            value={prefs.venueSetup}
            onChange={(v) => setPrefs({ venueSetup: v })}
          />
          {prefs.venueSetup && (
            <>
              <Divider inset={56} />
              <SetupCode />
            </>
          )}
        </Group>
        {walkLogsEnabled ? (
          <Group title="Walk logs (test build)">
            <WalkLogsRows />
          </Group>
        ) : null}
        <Group title="Privacy">
          <Row
            icon="share"
            title="Share anonymous usage"
            detail="Searches, routes started and arrivals (random id per launch), plus which venue beacons your phone hears during live guidance, help venues keep signs, maps and beacons working. Never your position."
            value={prefs.shareUsage}
            onChange={(v) => setPrefs({ shareUsage: v })}
          />
          <Divider inset={56} />
          <Info
            icon="lock"
            title="Position stays on this phone"
            detail="TURN computes where you are on the device and does not upload location traces."
          />
          {apiBase() && (
            <>
              <Divider inset={56} />
              <Tap
                onPress={() => void Linking.openURL(`${apiBase()}/privacy`)}
                style={{
                  padding: 16,
                  flexDirection: 'row',
                  gap: 14,
                  alignItems: 'center',
                }}
              >
                <Icon name="info" size={20} color={c.accentText} />
                <T v="callout" color={c.accentText} weight="600">
                  Read the privacy notice
                </T>
              </Tap>
            </>
          )}
        </Group>
        <Group title="About">
          <Info
            icon="navigate"
            title={`TURN ${Constants.expoConfig?.version ?? ''}`}
            detail={`Venue server: ${apiBase() ?? 'not configured'}`}
          />
          <Divider inset={56} />
          <Tap
            onPress={() => setPrefs({ onboarded: false })}
            style={{
              padding: 16,
              flexDirection: 'row',
              gap: 14,
              alignItems: 'center',
            }}
          >
            <Icon name="play" size={20} color={c.accentText} />
            <T v="callout" color={c.accentText} weight="600">
              Show the introduction again
            </T>
          </Tap>
        </Group>
      </ScrollView>
    </View>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const { c } = useTheme();
  return (
    <View style={{ gap: 8 }}>
      <T
        v="callout"
        weight="600"
        color={c.textMuted}
        heading
        style={{ marginLeft: 4 }}
      >
        {title}
      </T>
      <View
        style={{
          backgroundColor: c.surface,
          borderRadius: 18,
          overflow: 'hidden',
        }}
      >
        {children}
      </View>
    </View>
  );
}

function Row({
  icon,
  title,
  detail,
  value,
  onChange,
}: {
  icon: string;
  title: string;
  detail: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  const { c } = useTheme();
  return (
    <View
      style={{
        padding: 16,
        flexDirection: 'row',
        gap: 14,
        alignItems: 'center',
      }}
    >
      <Icon name={icon} size={22} color={c.textMuted} />
      <View style={{ flex: 1, gap: 2 }}>
        <T v="callout" weight="600">
          {title}
        </T>
        <T v="caption" color={c.textMuted}>
          {detail}
        </T>
      </View>
      <Switch
        accessibilityLabel={title}
        accessibilityHint={detail}
        value={value}
        onValueChange={onChange}
        trackColor={{ true: c.accent, false: c.lineStrong }}
        thumbColor="#FFFFFF"
      />
    </View>
  );
}

function Info({
  icon,
  title,
  detail,
}: {
  icon: string;
  title: string;
  detail: string;
}) {
  const { c } = useTheme();
  return (
    <View
      style={{
        padding: 16,
        flexDirection: 'row',
        gap: 14,
        alignItems: 'center',
      }}
    >
      <Icon name={icon} size={22} color={c.textMuted} />
      <View style={{ flex: 1, gap: 2 }}>
        <T v="callout" weight="600">
          {title}
        </T>
        <T v="caption" color={c.textMuted}>
          {detail}
        </T>
      </View>
    </View>
  );
}
