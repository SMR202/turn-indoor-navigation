import { router } from 'expo-router';
import { useState } from 'react';
import {
  RefreshControl,
  ScrollView,
  useWindowDimensions,
  View,
} from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  bundledDemo,
  useCatalog,
  useVenue,
  type VenueSummary,
} from '../lib/api';
import { Icon, Mark } from '../components/icon';
import { Button, IconButton, T, Tap, useProgress } from '../components/ui';
import { VenueThumb } from '../map/VenueThumb';
import { F, shadow, usePrefs, useTheme } from '../theme';

export default function Home() {
  const { prefs } = usePrefs();
  return prefs.onboarded ? <Venues /> : <Onboarding />;
}

/**
 * One screen, one choice. What TURN needs (motion, compass, Bluetooth) is asked for when live
 * guidance starts, where the reason is plain; people in a corridor should not read four pages first.
 */
function Onboarding() {
  const { setPrefs } = usePrefs();
  const insets = useSafeAreaInsets();
  const reduce = useReducedMotion();
  const drawn = useProgress('mark', 900, 120);
  const draw = reduce ? 1 : drawn;
  return (
    <ScrollView
      role="main"
      style={{ flex: 1, backgroundColor: '#0B1220' }}
      contentContainerStyle={{
        flexGrow: 1,
        paddingTop: insets.top + 24,
        paddingBottom: insets.bottom + 16,
        paddingHorizontal: 24,
        alignItems: 'center',
      }}
    >
      <View
        style={{
          flex: 1,
          minHeight: 180,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Mark size={128} tile="#0B1220" progress={draw} />
      </View>
      <View style={{ width: '100%', maxWidth: 440, gap: 12 }}>
        <T v="display" color="#F4F5F8" heading>
          Find your way inside
        </T>
        <T v="body" color="#C3CAD5">
          Pick a place in the building and TURN walks you there, turn by turn.
        </T>
        <T v="body" color="#C3CAD5">
          No account. Your position is worked out on this phone and stays on it.
        </T>
        <Button
          label="Scan a TURN code"
          icon="qr"
          style={{ marginTop: 16 }}
          onPress={() => {
            setPrefs({ onboarded: true });
            router.push('/scan');
          }}
        />
        <Tap
          onPress={() => setPrefs({ onboarded: true })}
          style={{
            minHeight: 52,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <T v="callout" weight="600" color="#F4F5F8">
            Choose a venue
          </T>
        </Tap>
      </View>
    </ScrollView>
  );
}

function Venues() {
  const { c, dark, map } = useTheme();
  const insets = useSafeAreaInsets();
  const [refresh, setRefresh] = useState(0);
  const catalog = useCatalog(refresh);
  const { width } = useWindowDimensions();
  const cardW = Math.min(width, 640) - 40;
  return (
    <View role="main" style={{ flex: 1, backgroundColor: c.background }}>
      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + 12,
          paddingBottom: insets.bottom + 32,
          alignItems: 'center',
        }}
        refreshControl={
          <RefreshControl
            refreshing={catalog.loading && refresh > 0}
            onRefresh={() => setRefresh((r) => r + 1)}
          />
        }
      >
        <View style={{ width: cardW }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              height: 48,
            }}
          >
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
            >
              <Mark size={30} tile={c.text} stroke={c.background} />
              <T v="callout" weight="600" style={{ letterSpacing: 3.2 }}>
                TURN
              </T>
            </View>
            <IconButton
              icon="sliders"
              label="Settings"
              tone="sunken"
              size={44}
              onPress={() => router.push('/settings')}
            />
          </View>
          <View style={{ marginTop: 26, gap: 6 }}>
            <T v="display" heading>
              Where are you{'\n'}going today?
            </T>
            <T v="body" color={c.textMuted}>
              Indoor maps and step-by-step directions for the places you visit.
            </T>
          </View>
          <View>
            <Tap
              onPress={() => router.push('/scan')}
              style={[
                {
                  marginTop: 22,
                  borderRadius: 20,
                  backgroundColor: c.text,
                  padding: 18,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 14,
                },
                shadow('floating', dark),
              ]}
            >
              <View
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 14,
                  backgroundColor: c.accent,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon name="qr" size={22} color="#FFFFFF" />
              </View>
              <View style={{ flex: 1 }}>
                <T v="callout" weight="600" color={c.background}>
                  Scan a TURN code
                </T>
                <T v="caption" color={dark ? '#3A4456' : '#A3AAB6'}>
                  Opens the venue and starts from where you stand
                </T>
              </View>
              <Icon
                name="forward"
                size={18}
                color={dark ? '#3A4456' : '#A3AAB6'}
              />
            </Tap>
          </View>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'baseline',
              justifyContent: 'space-between',
              marginTop: 30,
              marginBottom: 12,
            }}
          >
            <T v="headline" heading>
              Venues
            </T>
            <T v="caption" color={catalog.online ? c.success : c.textSubtle}>
              {catalog.loading
                ? 'Checking…'
                : catalog.online
                  ? 'Up to date'
                  : 'Offline, showing saved venues'}
            </T>
          </View>
          <View style={{ gap: 14 }}>
            {catalog.venues.map((v) => (
              <View key={v.id}>
                <VenueCard venue={v} width={cardW} palette={map} />
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

function VenueCard({
  venue,
  width,
  palette,
}: {
  venue: VenueSummary;
  width: number;
  palette: ReturnType<typeof useTheme>['map'];
}) {
  const { c, dark } = useTheme();
  // Downloads (and caches) the published package so the card can show a real miniature.
  const state = useVenue(venue.id);
  const pkg = state.status === 'ready' ? state.bundle.pkg : null;
  const facts = [
    // Private test venues carry a technical note instead of an address.
    /private|lan only/i.test(venue.address ?? '') ? null : venue.address,
    `${venue.places} places`,
    venue.floors > 1 ? `${venue.floors} floors` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <Tap
      scaleTo={0.985}
      accessibilityLabel={[
        venue.name,
        facts,
        venue.private ? 'Private' : null,
        venue.id === bundledDemo.summary.id ? 'Demo venue' : null,
      ]
        .filter(Boolean)
        .join(', ')}
      onPress={() =>
        router.push({ pathname: '/venue/[id]', params: { id: venue.id } })
      }
      style={[
        { borderRadius: 22, backgroundColor: c.surface, overflow: 'hidden' },
        shadow('card', dark),
      ]}
    >
      <View
        style={{
          height: 148,
          backgroundColor: palette.land,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {pkg ? (
          <VenueThumb pkg={pkg} palette={palette} width={width} height={148} />
        ) : (
          <Icon name="building" size={34} color={c.textSubtle} stroke={1.6} />
        )}
        <View
          style={{
            position: 'absolute',
            top: 12,
            left: 12,
            flexDirection: 'row',
            gap: 6,
          }}
        >
          {venue.private && <Tag icon="lock" text="Private" />}
          {venue.id === bundledDemo.summary.id && (
            <Tag icon="sun" text="Demo venue" />
          )}
        </View>
      </View>
      <View
        style={{
          padding: 16,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <T v="callout" weight="600" lines={1}>
            {venue.name}
          </T>
          <T v="caption" color={c.textMuted} lines={1}>
            {facts}
          </T>
        </View>
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 18,
            backgroundColor: c.accentSoft,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name="forward" size={17} color={c.accentText} stroke={2.4} />
        </View>
      </View>
    </Tap>
  );
}

function Tag({ icon, text }: { icon: string; text: string }) {
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        backgroundColor: 'rgba(11,18,32,0.78)',
        borderRadius: 999,
        paddingHorizontal: 9,
        height: 24,
      }}
    >
      <Icon name={icon} size={12} color="#FFFFFF" stroke={2.2} />
      <T
        v="caption"
        weight="600"
        color="#FFFFFF"
        style={{ fontSize: 11.5, fontFamily: F.semibold }}
      >
        {text}
      </T>
    </View>
  );
}
