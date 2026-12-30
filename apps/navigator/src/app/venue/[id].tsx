import { storeyHeight } from '@turn/positioning-core';
import { router, useLocalSearchParams } from 'expo-router';
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, {
  FadeIn,
  FadeInDown,
  FadeInUp,
  FadeOut,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { motion, placeCategories, type PlaceCategory } from '@turn/design';
import {
  applyPlaceOverrides,
  buildScene,
  followCamera,
  overviewBearing,
  pointAlong,
  NEUTRAL_GEOREFERENCE,
  openRoomIds,
  pointInPolygon,
  previewCourse,
  type P,
  type Scene,
  type ScenePlace,
} from '@turn/map-scene';
import {
  buildFusionMap,
  nearestRoutableNode,
  roomCentre,
  roomNameAt,
} from '@turn/positioning-runtime';
import { routeDistances } from '@turn/routing';
import type { VenuePackage } from '@turn/venue-model';
import { Icon } from '../../components/icon';
import { Sheet } from '../../components/sheet';
import {
  ConfirmLocationToast,
  RoughLocationChip,
  WhereAmISheet,
  type RoomChoice,
} from '../../components/where-am-i';
import {
  Badge,
  Button,
  Chip,
  Divider,
  IconButton,
  T,
  Tap,
} from '../../components/ui';
import { track } from '../../lib/analytics';
import {
  apiBase,
  postJson,
  useVenue,
  venueFor,
  type VenueBundle,
} from '../../lib/api';
import {
  arrivalClock,
  formatDistance,
  formatDuration,
  WALK_SPEED,
  type Step,
} from '../../lib/directions';
import {
  landingOnFloor,
  planJourney,
  positionOnJourney,
  watchRoute,
} from '../../lib/journey';
import { useFloorSensing } from '../../lib/floor-sense';
import { searchPlaces, suggestions } from '../../lib/search';
import { OfferEngine, type Offer, type OfferMemory } from '../../lib/offers';
import { placementsFor, useBeaconLayout } from '../../lib/beacons';
import { useSetupAccess } from '../../lib/setup-access';
import { useLiveSession } from '../../lib/live';
import { SmoothnessMeter } from '../../components/smoothness-meter';
import { useVenueOrientation } from '../../lib/orientation';
import { useDeviceProfile } from '../../lib/device-profile';
import { usePerformance } from '../../lib/performance';
import {
  announce,
  haptic,
  speak,
  useScreenReader,
  useSpokenGuidance,
} from '../../lib/feedback';
import { openingNow } from '../../lib/hours';
import { LiveDot } from '../../lib/live-dot';
import { load, save, useStored } from '../../lib/storage';
import {
  type CameraCommand,
  type CameraRequest,
  type MapUser,
} from '../../map/VenueMap';
import { floorCorners } from '../../map/map3d-shared';
import { VenueMap3D } from '../../map/VenueMap3D';
import { catColor, F, shadow, usePrefs, useTheme } from '../../theme';

export default function VenueScreen() {
  const { id, anchor } = useLocalSearchParams<{
    id: string;
    anchor?: string;
  }>();
  const state = useVenue(venueFor(String(id)));
  const { c } = useTheme();
  // A floor that became part of a building: open the building at the same marker.
  const movedTo = state.status === 'moved' ? state.venueId : null;
  useEffect(() => {
    if (movedTo)
      router.replace({
        pathname: '/venue/[id]',
        params: anchor ? { id: movedTo, anchor } : { id: movedTo },
      });
  }, [movedTo, anchor]);
  if (state.status === 'ready')
    return (
      <Experience
        key={state.bundle.pkg.revision}
        bundle={state.bundle}
        anchorId={anchor}
      />
    );
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: c.background,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
        gap: 16,
      }}
    >
      {state.status === 'loading' || state.status === 'moved' ? (
        <Animated.View
          entering={FadeIn.delay(150).duration(motion.duration.base)}
          style={{ alignItems: 'center', gap: 12 }}
        >
          <ActivityIndicator color={c.accentText} />
          <T v="caption" color={c.textMuted}>
            Opening the map…
          </T>
        </Animated.View>
      ) : (
        <>
          <Icon name="offline" size={34} color={c.textSubtle} />
          <T v="headline" center>
            {state.message}
          </T>
          <Button
            label="Back to venues"
            kind="secondary"
            onPress={() => router.back()}
          />
        </>
      )}
    </View>
  );
}

type Mode =
  | { kind: 'browse' }
  | { kind: 'search' }
  | { kind: 'place'; placeId: string }
  | { kind: 'route'; placeId: string }
  | { kind: 'navigate'; placeId: string }
  | { kind: 'arrived'; placeId: string };
type Start = {
  key: string;
  label: string;
  nodeId: string;
  point: P;
  floorId: string;
  kind: 'marker' | 'place' | 'entrance' | 'picked' | 'live';
  /** Direction the walker marked as facing (venue frame, rad); unset means "along the route". */
  headingRad?: number | null;
};
/** "Set my location": tap where you are, then optionally the way you are facing. */
type Pick = {
  stage: 'where' | 'facing';
  point: P | null;
  floorId: string;
  heading: number | null;
  error: string | null;
};
type Place = ScenePlace & { floorId: string; floorLabel: string };
type Guidance = 'demo' | 'steps' | 'live';

function nodePoint(pkg: VenuePackage, nodeId: string): P {
  const n = pkg.nodes.find((x) => x.id === nodeId)!;
  return { x: n.x, y: n.y };
}
function startOptions(pkg: VenuePackage, places: Place[]): Start[] {
  const markers: Start[] = pkg.anchors.map((a) => ({
    key: `m:${a.id}`,
    label: a.label,
    nodeId: a.nodeId,
    point: nodePoint(pkg, a.nodeId),
    floorId: a.floorId,
    kind: 'marker',
  }));
  const entrances: Start[] = places
    .filter((p) => p.category === 'exit')
    .map((p) => ({
      key: `p:${p.id}`,
      label: p.name,
      nodeId: p.nodeId,
      point: { x: p.x, y: p.y },
      floorId: p.floorId,
      kind: 'entrance',
    }));
  const rest: Start[] = places
    .filter((p) => p.category !== 'exit')
    .map((p) => ({
      key: `p:${p.id}`,
      label: p.name,
      nodeId: p.nodeId,
      point: { x: p.x, y: p.y },
      floorId: p.floorId,
      kind: 'place',
    }));
  return [...entrances, ...markers, ...rest];
}
const stepIcon = (k: Step['kind']) =>
  k === 'depart'
    ? 'turn-straight'
    : k === 'arrive'
      ? 'turn-arrive'
      : k === 'u-turn'
        ? 'turn-u'
        : k === 'level-up' || k === 'level-down'
          ? 'stairs'
          : k.includes('slight')
            ? `turn-${k}`
            : k.includes('left')
              ? 'turn-left'
              : 'turn-right';

function Experience({
  bundle,
  anchorId,
}: {
  bundle: VenueBundle;
  anchorId?: string;
}) {
  const { c, dark, map } = useTheme();
  const { prefs, setPrefs } = usePrefs();
  const insets = useSafeAreaInsets();
  const { height: H, width: W } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const screenReader = useScreenReader();
  // A mouse has no pinch, and a pinch is not for everyone.
  const zoomButtons =
    prefs.zoomButtons ||
    screenReader ||
    (Platform.OS === 'web' &&
      !!globalThis.matchMedia?.('(any-pointer: fine)').matches);
  const pkg = bundle.pkg;
  // A venue's brand colour (TURN Studio → Settings) tints the route and the visitor's dot.
  const accent = bundle.content.branding?.accent;
  const georef = useMemo(
    () => bundle.content.georeference ?? NEUTRAL_GEOREFERENCE,
    [bundle.content.georeference],
  );
  const palette = useMemo(
    () =>
      accent && /^#[0-9a-fA-F]{6}$/.test(accent)
        ? { ...map, route: accent, dot: accent, dotHalo: `${accent}26` }
        : map,
    [map, accent],
  );
  const scenes = useMemo(
    () =>
      Object.fromEntries(
        pkg.floors.map((f) => [
          f.id,
          applyPlaceOverrides(
            buildScene(pkg, f.id, palette),
            bundle.content.places,
          ),
        ]),
      ) as Record<string, Scene>,
    [pkg, palette, bundle.content.places],
  );
  /** Floors top to bottom, as a building reads. */
  const floors = useMemo(
    () => [...pkg.floors].sort((a, b) => b.level - a.level),
    [pkg],
  );
  const multiFloor = floors.length > 1;
  const places = useMemo<Place[]>(
    () =>
      pkg.floors.flatMap((f) =>
        scenes[f.id]!.places.filter(
          // Hidden places and places in staff-only rooms are not destinations.
          (p) =>
            !bundle.content.places[p.id]?.hidden &&
            !(p.roomId && bundle.content.rooms?.[p.roomId]?.restricted),
        ).map((p) => ({ ...p, floorId: f.id, floorLabel: f.label })),
      ),
    [pkg, scenes, bundle],
  );
  const placeById = useCallback(
    (id: string | null | undefined) => places.find((p) => p.id === id) ?? null,
    [places],
  );
  const starts = useMemo(() => startOptions(pkg, places), [pkg, places]);
  const [start, setStart] = useState<Start>(() => {
    const marker = anchorId
      ? starts.find((s) => s.key === `m:${anchorId}`)
      : undefined;
    return (
      marker ??
      starts[0] ?? {
        key: 'n0',
        label: 'Start',
        nodeId: pkg.nodes[0]!.id,
        point: nodePoint(pkg, pkg.nodes[0]!.id),
        floorId: pkg.nodes[0]!.floorId,
        kind: 'place',
      }
    );
  });
  /** Long buildings stand upright on an upright phone, with the way in at the bottom. */
  const overviewUp = useMemo(() => {
    const corners = pkg.floors.flatMap((f) => floorCorners(scenes[f.id]!));
    const door =
      places.find((p) => p.category === 'exit') ?? starts[0]?.point ?? null;
    return overviewBearing(corners, door, {
      width: W,
      height: H,
      insets: { top: 110, bottom: 150 },
      margin: { x: 26, top: 18, bottom: 22 },
      pitch: 0,
      georef,
    });
  }, [pkg, scenes, places, starts, georef, W, H]);
  const atMarker = start.kind === 'marker' || start.kind === 'picked';
  const [floorId, setFloorId] = useState(start.floorId);
  const floor = pkg.floors.find((f) => f.id === floorId) ?? pkg.floors[0]!;
  const scene = scenes[floor.id]!;
  const [mode, setMode] = useState<Mode>({ kind: 'browse' });
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<PlaceCategory | null>(null);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [pickingStart, setPickingStart] = useState(false);
  const [locating, setLocating] = useState<string | null>(null);
  const [pick, setPick] = useState<Pick | null>(null);
  const [stepFree, setStepFree] = useState(prefs.stepFree);
  const venueId = bundle.summary.id;
  // Beacons: the venue's layout with this phone's placements and calibrations on top.
  const setupAccess = useSetupAccess(venueId);
  const mayWrite = bundle.summary.private || setupAccess;
  const beaconLayout = useBeaconLayout(venueId, bundle.content, mayWrite);
  const placements = useMemo(
    () => placementsFor(beaconLayout.beacons),
    [beaconLayout.beacons],
  );
  const orientation = useVenueOrientation(venueId, bundle.source === 'live');
  const profile = useDeviceProfile(bundle.source === 'live');
  // What this phone can comfortably do decides the map's detail and the filter's size.
  const performance = usePerformance(prefs.simpleMap);
  const live = useLiveSession(
    pkg,
    venueId,
    placements,
    orientation,
    bundle.source === 'live',
    profile,
    performance.settings.particles,
    // Always on for the people who test it: development, private venues and setup phones.
    __DEV__ || mayWrite || bundle.content.livePosition === true,
  );
  const liveAvailability = live.availableOn(start.floorId);
  const [guidance, setGuidance] = useState<Guidance>(
    liveAvailability.available ? 'live' : 'steps',
  );
  const [walked, setWalked] = useState(0);
  const [stepIndex, setStepIndex] = useState(0);
  const [follow, setFollow] = useState(true);
  const [command, setCommand] = useState<CameraCommand | null>(null);
  const cmd = useRef(0);
  const camera = useCallback(
    (c: CameraRequest) => setCommand({ ...c, id: ++cmd.current }),
    [],
  );
  const [saved, setSaved] = useStored<string[]>('saved', []);
  const [recent, setRecent] = useStored<string[]>('recent-searches', []);
  const input = useRef<TextInput>(null);

  useEffect(() => track({ venueId, type: 'venue_opened' }), [venueId]);

  // ---- Live position: one continuous blue dot, from locating until leaving the venue ----------
  const dotRef = useRef<LiveDot | null>(null);
  dotRef.current ??= new LiveDot();
  const liveDot = dotRef.current;
  const liveFloor = live.floorId;
  const livePhase = live.state?.phase ?? 'idle';
  const navigating = mode.kind === 'navigate';
  const navLive = navigating && guidance === 'live';
  // The screen hears the dot about once a second while browsing, three times while navigating.
  const navLiveRef = useRef(navLive);
  navLiveRef.current = navLive;
  const [here, setHere] = useState<P | null>(null);
  useEffect(() => {
    let last = 0;
    let shown: P | null = null;
    return liveDot.subscribe((p) => {
      const now = Date.now();
      if (!p || navLiveRef.current || now - last >= 1000) {
        last = now;
        // While browsing, a dot that has barely moved (standing still, or the filter's small
        // wobble) does not redraw the whole screen: the map's own dot still moves.
        if (
          p &&
          shown &&
          !navLiveRef.current &&
          Math.hypot(p.x - shown.x, p.y - shown.y) < BROWSE_MOVE_METRES
        )
          return;
        shown = p;
        setHere(p);
      }
    });
  }, [liveDot]);
  // The smooth dot is driven by live positioning, or by the demo walk along the route.
  const dotDriver: 'live' | 'demo' | 'steps' | null = !navigating
    ? live.running
      ? 'live'
      : null
    : guidance === 'live'
      ? live.running
        ? 'live'
        : null
      : guidance;
  const driverRef = useRef(dotDriver);
  driverRef.current = dotDriver;
  /** Direction of the preview walk, or of the step being shown. */
  const demoHeading = useRef<number | null>(null);
  const heading = live.heading;
  useEffect(() => {
    if (!dotDriver) {
      liveDot.stop();
      return;
    }
    liveDot.run(
      dotDriver === 'live'
        ? () => heading()?.headingRad ?? null
        : () => demoHeading.current,
    );
    return () => liveDot.stop();
  }, [dotDriver, liveDot, heading]);
  const lastStepAt = useRef(0);
  const stepsSeen = useRef(0);
  useEffect(
    () =>
      live.onFix((st) => {
        if (st.steps !== stepsSeen.current) {
          stepsSeen.current = st.steps;
          lastStepAt.current = Date.now();
        }
        if (st.fix && driverRef.current === 'live')
          liveDot.update(
            st.fix,
            st.steps,
            // A position found again is shown at once, like a fix.
            st.fix.source === 'fix' || st.fix.source === 'recovered',
          );
      }),
    [live.onFix, liveDot],
  );
  useEffect(
    () =>
      liveDot.setTracking(
        dotDriver === 'demo' ||
          (dotDriver === 'live' && livePhase === 'tracking'),
      ),
    [liveDot, livePhase, dotDriver],
  );
  // Routes start from the live position unless the walker picked another start.
  const [useLiveStart, setUseLiveStart] = useState(true);
  const [navStart, setNavStart] = useState<Start | null>(null);
  const liveNodeId = useMemo(
    () =>
      here && liveFloor ? nearestRoutableNode(pkg, liveFloor, here).id : null,
    [pkg, liveFloor, here],
  );
  const liveStart: Start | null =
    live.running && here && liveFloor && liveNodeId
      ? {
          key: 'live',
          label: 'Your location',
          nodeId: liveNodeId,
          point: here,
          floorId: liveFloor,
          kind: 'live',
        }
      : null;
  const origin: Start =
    (mode.kind === 'navigate' || mode.kind === 'arrived') && navStart
      ? navStart
      : ((useLiveStart ? liveStart : null) ?? start);

  const destination = 'placeId' in mode ? placeById(mode.placeId) : null;
  const routing =
    mode.kind === 'route' ||
    mode.kind === 'navigate' ||
    mode.kind === 'arrived';
  const route = useMemo(() => {
    if (!routing || !destination) return null;
    return planJourney(
      pkg,
      origin.nodeId,
      destination.nodeId,
      { stepFree },
      scenes,
      destination.name,
    );
  }, [routing, destination, pkg, origin.nodeId, stepFree, scenes]);
  // Where the walker is on the journey, and the leg drawn on the floor being shown.
  const at = route ? positionOnJourney(route, walked) : null;
  const shownLegIndex = route
    ? route.legs.findIndex(
        (l, i) =>
          l.floorId === floorId &&
          (!at || at.floorId !== floorId || i === at.leg),
      )
    : -1;
  const shownLeg =
    route && shownLegIndex >= 0 ? route.legs[shownLegIndex]! : null;
  const floorLabel = (id: string | undefined) =>
    pkg.floors.find((f) => f.id === id)?.label ?? '';

  // Walking distance from the start to every place, for list rows: one shortest-path search from
  // the start reaches every place (it used to be one full route per place, redone whenever the
  // live position passed a new node).
  const distances = useMemo(() => {
    const byNode = routeDistances(pkg, origin.nodeId, { stepFree });
    const out = new Map<string, number>();
    for (const p of places) {
      const d = byNode.get(p.nodeId);
      if (d !== undefined) out.set(p.id, d);
    }
    return out;
  }, [places, pkg, origin.nodeId, stepFree]);

  // ---- Guidance -------------------------------------------------------------------------------
  useEffect(() => {
    if (mode.kind !== 'navigate' || guidance !== 'demo' || !route) return;
    const timer = setInterval(
      () =>
        setWalked((w) => Math.min(route.length, w + WALK_SPEED * 1.2 * 0.5)),
      500,
    );
    return () => clearInterval(timer);
  }, [mode.kind, guidance, route]);
  useEffect(() => {
    if (mode.kind === 'navigate' && guidance === 'steps' && route)
      setWalked(route.steps[stepIndex]?.along ?? 0);
  }, [stepIndex, guidance, mode.kind, route]);

  // Turns, floor changes and arrival, read out and felt (feature-detected; settings can mute).
  useSpokenGuidance(
    mode.kind === 'navigate',
    route?.steps ?? null,
    walked,
    guidance === 'live' ? 3 : 1.5,
  );

  // The same for screen readers: what to do now, once per step, and where the journey ended.
  const saying =
    mode.kind === 'navigate' && route
      ? guidance === 'live' && livePhase !== 'tracking'
        ? null
        : (route.steps[
            Math.min(
              route.steps.length - 1,
              Math.max(
                0,
                route.steps.findLastIndex((s) => s.along <= walked + 0.6),
              ) + 1,
            )
          ] ?? null)
      : null;
  const sayingText = saying
    ? `${saying.text}, in ${formatDistance(Math.max(1, saying.along - walked))}`
    : null;
  const sayingStep = saying ? route?.steps.indexOf(saying) : null;
  useEffect(() => {
    // With spoken directions on, the voice already says it.
    if (sayingText && !(prefs.voice && Platform.OS !== 'web'))
      announce(sayingText);
  }, [sayingStep, route]);
  useEffect(() => {
    if (mode.kind === 'arrived')
      announce(
        `You have arrived at ${destination?.name ?? 'your destination'}`,
      );
  }, [mode.kind]);

  // Live navigation: the route snaps the dot and gently pulls the filter; progress follows the dot.
  const offRouteSince = useRef<number | null>(null);
  const liveLeg = at?.leg ?? 0;
  const liveRoute = navLive ? (route?.legs[liveLeg]?.points ?? null) : null;
  const setLiveRoute = live.setRoute;
  useEffect(() => setLiveRoute(liveRoute), [setLiveRoute, liveRoute]);
  // The dot's floor and route: walls and doors of that floor, the leg being walked.
  const guided = dotDriver === 'demo' || dotDriver === 'steps';
  const dotFloor = guided ? (at?.floorId ?? null) : liveFloor;
  const dotRoute = guided ? (route?.legs[liveLeg]?.points ?? null) : liveRoute;
  useEffect(
    () => liveDot.setMap(dotFloor ? buildFusionMap(pkg, dotFloor) : null),
    [liveDot, pkg, dotFloor],
  );
  useEffect(() => liveDot.setRoute(dotRoute), [liveDot, dotRoute]);
  useEffect(() => {
    if (dotDriver !== 'demo' || !at) return;
    demoHeading.current = at.headingRad;
    liveDot.update(
      { x: at.x, y: at.y, sigma: 1.2 },
      Math.round(walked * 10),
      false,
    );
  }, [dotDriver, at?.x, at?.y, walked, liveDot]);
  // Step by step: each tap walks the dot and the map to the next turn, so the way there is seen.
  useEffect(() => {
    if (dotDriver !== 'steps' || !at || !route) return;
    const leg = route.legs[at.leg]!;
    // At a turn, face the way that comes next, not the way just walked.
    demoHeading.current = pointAlong(
      leg.points,
      walked - leg.offset + 0.5,
    ).headingRad;
    const to = Math.max(0, Math.min(leg.length, walked - leg.offset));
    const from = liveDot.current();
    const metres = from ? Math.hypot(at.x - from.x, at.y - from.y) : 0;
    liveDot.glideAlong(
      leg.points,
      to,
      reduceMotion ? 0 : Math.min(1.8, 0.6 + metres / 22),
    );
  }, [dotDriver, at?.leg, walked, route, liveDot, reduceMotion]);
  const liveSigma = live.state?.sigma ?? null;
  // Shown at once (HCI: feedback before the reroute): off the line, or walking away from it.
  const [routeAlert, setRouteAlert] = useState<'off' | 'back' | null>(null);
  const backSaid = useRef(false);
  useEffect(() => {
    if (!navLive) setRouteAlert(null);
  }, [navLive]);
  useEffect(() => {
    if (!navLive || !here || !route) return;
    const leg = route.legs[liveLeg]!;
    if (leg.floorId !== liveFloor) return;
    const w = watchRoute({
      leg,
      here,
      sigma: liveSigma,
      walked,
      steps: route.steps,
    });
    if (w.offLine) {
      offRouteSince.current ??= Date.now();
      const off = Date.now() - offRouteSince.current;
      if (off > 1500) setRouteAlert('off');
      if (off > 6000) {
        // Off the route for a while: route again from where the walker is.
        offRouteSince.current = null;
        setRouteAlert(null);
        speak(
          w.missedTurn
            ? 'You passed your turn. Here is a new route.'
            : 'You are off the route. Here is a new one.',
        );
        haptic('warning');
        const node = nearestRoutableNode(pkg, leg.floorId, here);
        setNavStart({
          key: `live-${Date.now()}`,
          label: 'Your location',
          nodeId: node.id,
          point: here,
          floorId: leg.floorId,
          kind: 'live',
        });
        setWalked(0);
      }
      return;
    }
    offRouteSince.current = null;
    setRouteAlert(w.behind ? 'back' : null);
    if (w.behind && !backSaid.current) {
      backSaid.current = true;
      speak('Turn around. Your destination is the other way.');
      haptic('warning');
    } else if (!w.behind) backSaid.current = false;
    // Stay on this floor's leg until the walker confirms the floor change.
    setWalked((x) =>
      Math.max(x, Math.min(w.along, leg.offset + leg.length - 0.01)),
    );
  }, [navLive, here, route, liveLeg, liveSigma, pkg, liveFloor]);
  const nextLeg = route?.legs[liveLeg + 1] ?? null;
  const atFloorChange = Boolean(
    navLive &&
    route &&
    nextLeg &&
    walked >= route.legs[liveLeg]!.offset + route.legs[liveLeg]!.length - 2.5,
  );
  const continueOnNextFloor = () => {
    if (!nextLeg) return;
    const [a, b] = nextLeg.points;
    setWalked(nextLeg.offset + 0.05);
    setFloorId(nextLeg.floorId);
    setFollow(true);
    void live.start(nextLeg.points[0]!, nextLeg.floorId, {
      heading: a && b ? Math.atan2(b.y - a.y, b.x - a.x) : 0,
      facing: 'route',
      route: nextLeg.points,
    });
  };
  // The floor changes by itself (Plan 005 §6): the barometer, beacons and the route decide.
  const arriveOnFloor = (toFloor: string) => {
    if (!liveFloor || toFloor === liveFloor) return;
    haptic('success');
    if (navLive && nextLeg && nextLeg.floorId === toFloor) {
      speak(`${floorLabel(toFloor)}.`);
      continueOnNextFloor();
      return;
    }
    const land = landingOnFloor(pkg, liveFloor, toFloor, here ?? start.point);
    if (!land) return;
    setFloorId(toFloor);
    setFollow(true);
    void live.start(land.point, toFloor, { sigma: 2.5 });
    if (navigating) {
      // Not the floor the route expected: go on from where the walker really is.
      speak(`You are on ${floorLabel(toFloor)}. Here is a new route.`);
      setNavStart({
        key: `floor-${Date.now()}`,
        label: 'Your location',
        nodeId: land.nodeId,
        point: land.point,
        floorId: toFloor,
        kind: 'live',
      });
      setWalked(0);
    } else speak(`${floorLabel(toFloor)}.`);
  };
  const floorSense = useFloorSensing({
    floors: pkg.floors,
    floorHeight: storeyHeight(pkg.floors),
    liveFloorId: live.running ? liveFloor : null,
    stepping: () => Date.now() - lastStepAt.current < 2500,
    votes: live.floorVotes,
    expectedFloorId: atFloorChange && nextLeg ? nextLeg.floorId : null,
    onChange: (change) => arriveOnFloor(change.floorId),
  });
  // Demo and step guidance carry the map to the walker's floor.
  useEffect(() => {
    if (
      mode.kind === 'navigate' &&
      guidance !== 'live' &&
      follow &&
      at &&
      at.floorId !== floorId
    )
      setFloorId(at.floorId);
  }, [mode.kind, guidance, follow, at?.floorId, floorId]);
  useEffect(() => {
    const within = guidance === 'live' ? 3 : 0.4;
    if (mode.kind === 'navigate' && route && walked >= route.length - within) {
      const id = mode.placeId;
      const t = setTimeout(() => {
        setMode({ kind: 'arrived', placeId: id });
        track({ venueId, type: 'arrived', placeId: id });
        const name = placeById(id)?.name;
        speak(name ? `You have arrived at ${name}.` : 'You have arrived.');
        haptic('success');
      }, 400);
      return () => clearTimeout(t);
    }
  }, [walked, mode, route, venueId, guidance]);

  // Locate automatically: at a scanned TURN code, or with the venue's beacons.
  const autoLocated = useRef(false);
  const [locateNote, setLocateNote] = useState<string | null>(null);
  // A failed "find me" says why for a few seconds, then gets out of the way.
  useEffect(() => {
    if (!locateNote) return;
    const t = setTimeout(() => setLocateNote(null), 7000);
    return () => clearTimeout(t);
  }, [locateNote]);
  const findMe = useCallback(
    (silent = false, done?: (found: boolean) => void) => {
      if (!live.canLocate) return;
      setLocating('busy');
      void live.locate(5000).then((r) => {
        setLocating(null);
        if (!r.fix || !live.availableOn(r.fix.floorId).available) {
          if (!silent) setLocateNote(r.fix ? null : r.reason);
          done?.(false);
          return;
        }
        setLocateNote(null);
        setFloorId(r.fix.floorId);
        setUseLiveStart(true);
        setFollow(true);
        void live.start({ x: r.fix.x, y: r.fix.y }, r.fix.floorId, {
          sigma: Math.max(1.5, r.fix.sigma),
        });
        done?.(true);
      });
    },
    [live.canLocate, live.locate, live.availableOn, live.start],
  );
  useEffect(() => {
    if (Platform.OS === 'web' || live.running || autoLocated.current) return;
    if (anchorId && start.kind === 'marker') {
      autoLocated.current = true;
      if (live.availableOn(start.floorId).available)
        void live.start(start.point, start.floorId);
      return;
    }
    if (live.canLocate) {
      autoLocated.current = true;
      findMe(true);
    }
  }, [live.canLocate, live.running, anchorId, start, findMe]);
  // ---- "Not here?": the walker puts TURN right; every answer is a labelled example ----------
  type Before = { x: number; y: number; sigma: number; room: string | null };
  const [where, setWhere] = useState<{
    belief: RoomChoice[];
    before: Before | null;
  } | null>(null);
  const [confirmFix, setConfirmFix] = useState<{
    label: string;
    before: Before | null;
  } | null>(null);
  const floorRooms = useMemo<RoomChoice[]>(() => {
    const f = pkg.floors.find((x) => x.id === (liveFloor ?? floorId));
    return (f?.rooms ?? [])
      .filter((r) => r.kind !== 'fixture' && r.name)
      .map((r) => ({ roomId: r.id, name: r.name, ...roomCentre(r.polygon) }));
  }, [pkg, liveFloor, floorId]);
  const sendFeedback = useCallback(
    (
      kind: 'room' | 'point' | 'relocate' | 'confirmed',
      room: string | null,
      point: P | null,
      before: Before | null,
    ) => {
      if (!mayWrite || !liveFloor) return;
      void postJson(
        `/public/venues/${encodeURIComponent(venueId)}/location-feedback`,
        {
          platform: `${Platform.OS} ${String(Platform.Version)}`.slice(0, 40),
          kind,
          floorId: liveFloor,
          room,
          point,
          before,
          readings: live.readings().slice(0, 64),
        },
      ).catch(() => undefined);
    },
    [mayWrite, liveFloor, venueId, live.readings],
  );
  const openWhere = useCallback(() => {
    const belief = live.roomBelief();
    const shown = liveDot.current();
    setWhere({
      belief,
      before: shown
        ? {
            x: shown.x,
            y: shown.y,
            sigma: liveDot.snapshot().sigma,
            room: belief[0]?.name ?? null,
          }
        : null,
    });
  }, [live.roomBelief, liveDot]);

  const showLive =
    !pick &&
    ((dotDriver === 'live' &&
      liveFloor === floorId &&
      !(navigating && guidance !== 'live')) ||
      (guided && at?.floorId === floorId));

  const user: MapUser | null = useMemo(() => {
    if (pick)
      return pick.point && pick.floorId === floorId
        ? {
            x: pick.point.x,
            y: pick.point.y,
            sigma: 0.8,
            heading: pick.heading,
            live: true,
          }
        : null;
    // The live dot is drawn by the map itself (LiveDot); these are the other dots.
    if (live.running && !navigating) return null;
    if (mode.kind === 'navigate') return null;
    if (mode.kind === 'arrived' && route) {
      const last = route.legs.at(-1)!;
      if (last.floorId !== floorId) return null;
      const p = last.points.at(-1)!;
      return { x: p.x, y: p.y, sigma: 1, heading: null, live: true };
    }
    if (atMarker && start.floorId === floorId)
      return {
        x: start.point.x,
        y: start.point.y,
        sigma: 1.5,
        heading: start.headingRad ?? null,
        live: true,
      };
    return null;
  }, [
    pick,
    start.headingRad,
    mode.kind,
    route,
    // The journey position is a new object on every render: depend on what is read from it.
    at?.x,
    at?.y,
    at?.floorId,
    at?.headingRad,
    guidance,
    atMarker,
    start.point,
    start.floorId,
    floorId,
    live.running,
    navigating,
  ]);

  const current = route
    ? Math.max(
        0,
        route.steps.findLastIndex((s) => s.along <= walked + 0.6),
      )
    : 0;
  const next =
    route?.steps[Math.min(route.steps.length - 1, current + 1)] ?? null;

  // ---- Map look: which rooms open up, and where the camera director wants the view -----------
  // 2D by choice (the button), or because this phone is on the light tier.
  const [flatChoice, setFlat] = useState<boolean | null>(null);
  const flat = flatChoice ?? !performance.settings.map3d;
  const routing3d = routing && destination?.floorId === floorId;
  // Rooms along the route only change with the route; the walker's room is looked up on its own,
  // so a moving dot no longer walks the whole route through every room on each update.
  const routeRooms = useMemo(
    () =>
      openRoomIds(scene, {
        route: shownLeg?.points ?? null,
        keep: routing3d ? [destination?.roomId] : [],
      }),
    [scene, shownLeg, routing3d, destination],
  );
  const userAt = here && (dotFloor ?? liveFloor) === floorId ? here : null;
  const userRooms = useMemo(
    () => (userAt ? openRoomIds(scene, { user: userAt }) : []),
    [scene, userAt],
  );
  // The same list object while its rooms stay the same, so a moving dot does not redraw the map.
  const openRoomsKept = useRef<string[]>([]);
  const openRooms = useMemo(() => {
    const next = [...new Set([...routeRooms, ...userRooms])].sort();
    const kept = openRoomsKept.current;
    if (kept.length === next.length && kept.every((id, i) => id === next[i]))
      return kept;
    openRoomsKept.current = next;
    return next;
  }, [routeRooms, userRooms]);
  const walkedLeg = route?.legs[liveLeg] ?? null;
  const nextManoeuvre = route
    ? (route.steps.find(
        (st) => st.along > walked + 0.5 && st.kind !== 'arrive',
      ) ?? null)
    : null;
  const followCam = useMemo(
    () =>
      navigating
        ? followCamera({
            route: walkedLeg?.points ?? null,
            along: walkedLeg ? Math.max(0, walked - walkedLeg.offset) : 0,
            toManoeuvre:
              nextManoeuvre &&
              walkedLeg &&
              nextManoeuvre.along <= walkedLeg.offset + walkedLeg.length + 0.5
                ? nextManoeuvre.along - walked
                : null,
            lastLeg: !!route && liveLeg === route.legs.length - 1,
            heading: null,
            viewportWidth: W,
            flat,
          })
        : null,
    [navigating, walkedLeg, walked, nextManoeuvre, route, liveLeg, W, flat],
  );

  // ---- Offers near a place (Plan 005 §11): decided here, on the phone ------------------------
  const [nudge, setNudge] = useState<Offer | null>(null);
  const offerEngine = useMemo(() => {
    const list = prefs.offers ? (bundle.content.offers ?? []) : [];
    if (!list.length) return null;
    return new OfferEngine(
      list.filter((o) => places.some((p) => p.id === o.placeId)),
      new Map(
        places.map((p) => [p.id, { floorId: p.floorId, x: p.x, y: p.y }]),
      ),
      load<OfferMemory>(`offers-${venueId}`, {}),
    );
  }, [prefs.offers, bundle.content.offers, places, venueId]);
  const offerTick = useRef(0);
  const offerFloor = dotFloor ?? liveFloor;
  const offerBusy =
    !!nudge ||
    !!pick ||
    mode.kind === 'search' ||
    mode.kind === 'arrived' ||
    (navigating && nextManoeuvre !== null && nextManoeuvre.along - walked < 10);
  useEffect(() => {
    if (!offerEngine || !here || !offerFloor) return;
    const now = Date.now();
    if (now - offerTick.current < 1000) return;
    offerTick.current = now;
    const o = offerEngine.update({
      now: new Date(now),
      floorId: offerFloor,
      x: here.x,
      y: here.y,
      sigma: dotDriver === 'demo' ? 1.2 : (liveSigma ?? 3),
      busy: offerBusy,
    });
    if (!o) return;
    save(`offers-${venueId}`, offerEngine.remembered);
    haptic('tap');
    setNudge(o);
    track({ venueId, type: 'offer_shown', placeId: o.placeId, query: o.id });
  }, [offerEngine, here, offerFloor, offerBusy, dotDriver, liveSigma, venueId]);
  // A nudge leaves by itself; it never needs an answer.
  useEffect(() => {
    if (!nudge) return;
    const t = setTimeout(() => setNudge(null), 14000);
    return () => clearTimeout(t);
  }, [nudge]);
  const nudgePlace = nudge ? placeById(nudge.placeId) : null;

  // A large correction is said, not hidden (Plan 005 §4.8): trust survives an honest "updated".
  const [positionNote, setPositionNote] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = liveDot.onJump(() => {
      if (driverRef.current !== 'live') return;
      setPositionNote(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setPositionNote(false), 3500);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [liveDot]);

  // After a look around, guidance takes the camera back (Plan 005 §5.2).
  const lastGesture = useRef(0);
  const [turned, setTurned] = useState(false);
  useEffect(() => {
    if (!navigating || follow) return;
    const t = setInterval(() => {
      if (Date.now() - lastGesture.current > 10000) setFollow(true);
    }, 1000);
    return () => clearInterval(t);
  }, [navigating, follow]);

  // ---- Layout / camera insets ----------------------------------------------------------------
  const topBar = insets.top + 64 + (mode.kind === 'browse' ? 46 : 0);
  const fullSheet = H - insets.top - 76;
  const snaps = useMemo(() => {
    const full = fullSheet;
    if (mode.kind === 'place')
      return [262 + insets.bottom, Math.min(full, H * 0.62)];
    if (mode.kind === 'route')
      return [318 + insets.bottom, Math.min(full, H * 0.66)];
    return [148 + insets.bottom, Math.round(H * 0.46), full];
  }, [mode.kind, H, insets, fullSheet]);
  const sheetVisible = pick
    ? 176 + insets.bottom
    : mode.kind === 'navigate'
      ? 132 + insets.bottom
      : mode.kind === 'arrived'
        ? 260
        : snaps[Math.min(sheetIndex, snaps.length - 1)]!;
  // What covers the bottom of the map right now, in pixels: the sheet writes it as it moves, the
  // fixed panels spring to theirs. The map controls ride on it.
  const covered = useSharedValue(0);
  const panel =
    pick || mode.kind === 'navigate' || mode.kind === 'arrived'
      ? sheetVisible
      : null;
  useEffect(() => {
    if (panel !== null) covered.value = withSpring(panel, motion.spring.panel);
  }, [panel, covered]);
  const riding = useAnimatedStyle(() => {
    const hide = H * 0.5;
    return {
      transform: [{ translateY: -Math.min(covered.value, hide + 60) - 12 }],
      opacity: Math.max(0, Math.min(1, (hide + 60 - covered.value) / 60)),
    };
  });
  const mapInsets = useMemo(
    () => ({
      top: mode.kind === 'navigate' ? insets.top + 150 : topBar,
      bottom: Math.min(sheetVisible, H * 0.5),
    }),
    [mode.kind, insets.top, topBar, sheetVisible, H],
  );

  // ---- Actions --------------------------------------------------------------------------------
  const select = useCallback(
    (placeId: string | null) => {
      if (mode.kind === 'navigate') return;
      const p = placeById(placeId);
      if (!p) {
        if (mode.kind === 'place') setMode({ kind: 'browse' });
        return;
      }
      input.current?.blur();
      haptic('tap');
      if (p.floorId !== floorId) setFloorId(p.floorId);
      setMode({ kind: 'place', placeId: p.id });
      setSheetIndex(0);
      // Looking at a place: stop following the live dot until the walker asks again.
      setFollow(false);
      camera({ kind: 'point', x: p.x, y: p.y });
      track({ venueId, type: 'place_viewed', placeId: p.id });
      if (query.trim()) {
        track({ venueId, type: 'search', query: query.trim(), placeId: p.id });
        setRecent((r) =>
          [query.trim(), ...r.filter((x) => x !== query.trim())].slice(0, 6),
        );
      }
    },
    [mode.kind, placeById, camera, venueId, query, setRecent, floorId],
  );
  const preview = (placeId: string) => {
    setMode({ kind: 'route', placeId });
    setSheetIndex(0);
    setPickingStart(false);
    setWalked(0);
    setStepIndex(0);
  };
  useEffect(() => {
    if (mode.kind !== 'route' || !route) return;
    const first = route.legs[0]!;
    setFloorId(first.floorId);
    setFollow(false);
    camera({
      kind: 'points',
      points: first.points,
      courseRad: previewCourse(first.points),
    });
  }, [mode.kind, route]);
  /**
   * Start walks the route: live when this phone can position itself here, otherwise step by step.
   * `demo` plays the route as a preview.
   */
  const startGuidance = (
    how: Guidance = liveAvailability.available ? 'live' : 'steps',
  ) => {
    if (mode.kind !== 'route') return;
    const guidance = how;
    setGuidance(how);
    setWalked(0);
    setStepIndex(0);
    setFollow(true);
    setMode({ kind: 'navigate', placeId: mode.placeId });
    setNavStart(origin);
    track({ venueId, type: 'route_started', placeId: mode.placeId });
    if (guidance === 'live' && route) {
      const first = route.legs[0]!;
      setFloorId(first.floorId);
      // Already live on this floor: keep the running dot. Otherwise start at the route's start.
      if (!live.running || liveFloor !== first.floorId) {
        const [a, b] = first.points;
        const marked = origin.headingRad ?? null;
        void live.start(origin.point, first.floorId, {
          heading: marked ?? (a && b ? Math.atan2(b.y - a.y, b.x - a.x) : 0),
          facing: marked === null ? 'route' : 'chosen',
          route: first.points,
        });
      }
    }
  };
  const end = () => {
    setNavStart(null);
    if (mode.kind === 'navigate')
      track({ venueId, type: 'route_cancelled', placeId: mode.placeId });
    const id = 'placeId' in mode ? mode.placeId : null;
    setMode(id ? { kind: 'place', placeId: id } : { kind: 'browse' });
    setWalked(0);
    camera({ kind: 'fit' });
  };
  // ---- Set my location ------------------------------------------------------------------------
  const walkable = useMemo(
    () => buildFusionMap(pkg, floor.id).walkable,
    [pkg, floor.id],
  );
  // Where: move the map under a fixed pin (no tap can drop it elsewhere). Facing: tap ahead.
  const [mapCenter, setMapCenter] = useState<P | null>(null);
  const beginPick = () => {
    setPickingStart(false);
    setFollow(false);
    setMapCenter(null);
    setPick({
      stage: 'where',
      point: null,
      floorId,
      heading: null,
      error: null,
    });
    // Start the pin on the walker's last known spot when there is one.
    const last =
      here && liveFloor === floorId
        ? here
        : start.floorId === floorId
          ? start.point
          : null;
    if (last) camera({ kind: 'point', x: last.x, y: last.y });
  };
  const confirmWhere = () => {
    if (!pick || !mapCenter) return;
    if (!walkable.some((poly) => pointInPolygon(mapCenter, poly)))
      setPick({
        ...pick,
        error:
          'The pin is outside the rooms and corridors. Move the map so it is inside one.',
      });
    else
      setPick({
        ...pick,
        stage: 'facing',
        point: mapCenter,
        floorId,
        error: null,
      });
  };
  const pickTap = (p: P) => {
    if (!pick || pick.stage === 'where') return;
    if (pick.point && pick.floorId === floorId) {
      const dx = p.x - pick.point.x,
        dy = p.y - pick.point.y;
      if (Math.hypot(dx, dy) > 0.3)
        setPick({ ...pick, heading: Math.atan2(dy, dx) });
    }
  };
  const finishPick = (heading: number | null) => {
    if (!pick?.point) return;
    const node = nearestRoutableNode(pkg, pick.floorId, pick.point);
    setStart({
      key: `pick-${Date.now()}`,
      label: `${roomNameAt(pkg, pick.floorId, pick.point) ?? 'Your spot'} (marked on the map)`,
      nodeId: node.id,
      point: pick.point,
      floorId: pick.floorId,
      kind: 'picked',
      headingRad: heading,
    });
    setFloorId(pick.floorId);
    setPick(null);
    setUseLiveStart(true);
    if (live.running)
      sendFeedback(
        'point',
        roomNameAt(pkg, pick.floorId, pick.point),
        pick.point,
        null,
      );
    if (Platform.OS !== 'web' && live.availableOn(pick.floorId).available) {
      setFollow(true);
      if (heading !== null || !live.running || liveFloor !== pick.floorId)
        void live.start(
          pick.point,
          pick.floorId,
          heading !== null ? { heading, facing: 'chosen' } : {},
        );
      else live.correct(pick.point);
    }
  };

  const back = useCallback(() => {
    if (pick) {
      setPick(null);
      return true;
    }
    if (mode.kind === 'browse') {
      router.back();
      return true;
    }
    if (mode.kind === 'navigate') end();
    else if (mode.kind === 'route')
      setMode({ kind: 'place', placeId: mode.placeId });
    else {
      setMode({ kind: 'browse' });
      setQuery('');
      setCategory(null);
      input.current?.blur();
      setSheetIndex(0);
    }
    return true;
  }, [mode, pick]);
  useEffect(() => {
    if (Platform.OS === 'web') {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && mode.kind !== 'browse') back();
      };
      globalThis.addEventListener('keydown', onKey);
      return () => globalThis.removeEventListener('keydown', onKey);
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', back);
    return () => sub.remove();
  }, [back]);

  // Search (Plan 005 §10): word starts, typos, everyday words, room numbers; nearest first.
  const searchable = useMemo(
    () =>
      places.map((p) => ({
        ...p,
        tags: bundle.content.places[p.id]?.tags,
        description: bundle.content.places[p.id]?.description,
      })),
    [places, bundle],
  );
  // Typing stays immediate: the search and its list follow at a lower priority, so a long list
  // never holds up the next key.
  const searchQuery = useDeferredValue(query);
  const results = useMemo<Place[]>(
    () =>
      searchPlaces(searchable, searchQuery, {
        category,
        distance: (id) => distances.get(id),
      }).map((h) => h.item),
    [searchable, searchQuery, category, distances],
  );
  const didYouMean = useMemo(
    () =>
      searchQuery.trim() && !results.length
        ? suggestions(searchable, searchQuery)
        : [],
    [searchable, searchQuery, results.length],
  );
  // A search that finds nothing is worth telling the venue about (anonymously), once it settles.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3 || results.length) return;
    const t = setTimeout(
      () => track({ venueId, type: 'search_failed', query: q }),
      1500,
    );
    return () => clearTimeout(t);
  }, [query, results.length, venueId]);
  const categoriesHere = useMemo(
    () =>
      (Object.keys(placeCategories) as PlaceCategory[]).filter(
        (k) =>
          k !== 'room' &&
          k !== 'circulation' &&
          places.some((p) => p.category === k),
      ),
    [places],
  );
  const isSaved = (id: string) => saved.includes(`${venueId}:${id}`);
  const toggleSave = (id: string) =>
    setSaved((s) =>
      s.includes(`${venueId}:${id}`)
        ? s.filter((x) => x !== `${venueId}:${id}`)
        : [...s, `${venueId}:${id}`],
    );
  const savedHere = places.filter((p) => isSaved(p.id));

  // ---- Render ---------------------------------------------------------------------------------
  const [allPlaces, setAllPlaces] = useState(false);
  // Rows are memoised: a position update or a new distance elsewhere does not redraw the list.
  const selectNow = useRef(select);
  selectNow.current = select;
  const onRow = useCallback((id: string) => selectNow.current(id), []);
  const placeRow = (p: Place) => (
    <PlaceRow
      key={p.id}
      place={p}
      multiFloor={multiFloor}
      hours={bundle.content.places[p.id]?.hours}
      distance={distances.get(p.id)}
      onSelect={onRow}
    />
  );
  const placesByDistance = useMemo(
    () =>
      places
        .slice()
        .sort(
          (a, b) => (distances.get(a.id) ?? 1e9) - (distances.get(b.id) ?? 1e9),
        ),
    [places, distances],
  );

  const browseSheet = (
    <>
      <View style={{ paddingHorizontal: 20, paddingBottom: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <T v="headline" heading lines={1} style={{ flexShrink: 1 }}>
            {bundle.summary.name}
          </T>
          {bundle.summary.private && (
            <Icon name="lock" size={15} color={c.textSubtle} />
          )}
        </View>
        <T v="caption" color={c.textMuted} lines={2}>
          {live.running
            ? livePhase === 'tracking'
              ? 'Live position on'
              : 'Starting live position'
            : atMarker
              ? `You are at ${start.label}`
              : bundle.summary.address || `${places.length} places`}
          {bundle.source === 'cached' ? ' (offline copy)' : ''}
        </T>
        {Platform.OS !== 'web' && prefs.venueSetup && (
          <Tap
            onPress={() =>
              router.push(`/beacons/${encodeURIComponent(venueId)}`)
            }
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              marginTop: 8,
              alignSelf: 'flex-start',
            }}
          >
            <Icon name="beacon" size={16} color={c.accentText} />
            <T v="caption" weight="600" color={c.accentText}>
              {beaconLayout.beacons.length
                ? `Beacons: ${beaconLayout.beacons.length} set up`
                : 'Set up beacons'}
            </T>
          </Tap>
        )}
      </View>
      <Divider />
      {savedHere.length > 0 && (
        <>
          <Section title="Saved" />
          {savedHere.map(placeRow)}
        </>
      )}
      <Section title="Nearest places" />
      {(allPlaces
        ? placesByDistance
        : placesByDistance.slice(0, LIST_FIRST)
      ).map(placeRow)}
      {!allPlaces && placesByDistance.length > LIST_FIRST && (
        <Tap
          onPress={() => setAllPlaces(true)}
          style={{ paddingHorizontal: 20, paddingVertical: 14 }}
        >
          <T v="callout" weight="600" color={c.accentText}>
            Show all {placesByDistance.length} places
          </T>
        </Tap>
      )}
    </>
  );

  const searchSheet = (
    <>
      {category && (
        <View
          style={{
            paddingHorizontal: 20,
            paddingBottom: 8,
            flexDirection: 'row',
          }}
        >
          <Chip
            label={placeCategories[category].label}
            icon={placeCategories[category].icon}
            selected
            onPress={() => setCategory(null)}
          />
        </View>
      )}
      {!query && !category && recent.length > 0 && (
        <>
          <Section title="Recent" />
          {recent.map((r) => (
            <Tap
              key={r}
              onPress={() => setQuery(r)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 14,
                paddingHorizontal: 20,
                paddingVertical: 12,
              }}
            >
              <Icon name="clock" size={20} color={c.textSubtle} />
              <T v="callout">{r}</T>
            </Tap>
          ))}
        </>
      )}
      <Section
        title={
          query || category
            ? `${results.length} result${results.length === 1 ? '' : 's'}`
            : 'Places'
        }
      />
      {results.map(placeRow)}
      {results.length === 0 && (
        <View style={{ paddingTop: 20, gap: 4 }}>
          <View style={{ paddingHorizontal: 32, alignItems: 'center', gap: 8 }}>
            <Icon name="search" size={28} color={c.textSubtle} />
            <T v="callout" color={c.textMuted} center>
              {query.trim()
                ? `Nothing here is called “${query.trim()}”.`
                : 'No places in this category.'}
            </T>
          </View>
          {didYouMean.length > 0 && (
            <>
              <Section title="Did you mean" />
              {didYouMean.map(placeRow)}
            </>
          )}
          {!category && (
            <>
              <Section title="Browse instead" />
              <View
                style={{
                  flexDirection: 'row',
                  flexWrap: 'wrap',
                  gap: 8,
                  paddingHorizontal: 20,
                }}
              >
                {categoriesHere.slice(0, 6).map((k) => (
                  <Chip
                    key={k}
                    label={placeCategories[k].label}
                    icon={placeCategories[k].icon}
                    iconColor={catColor(k)}
                    onPress={() => {
                      setQuery('');
                      setCategory(k);
                    }}
                  />
                ))}
              </View>
            </>
          )}
        </View>
      )}
    </>
  );

  const placeSheet = destination && (
    <View style={{ paddingHorizontal: 20, gap: 14 }}>
      <View style={{ flexDirection: 'row', gap: 14, alignItems: 'flex-start' }}>
        <Badge
          icon={destination.icon}
          color={catColor(destination.category)}
          size={46}
        />
        <View style={{ flex: 1, gap: 2 }}>
          <T v="title" heading lines={3}>
            {destination.name}
          </T>
          <T v="caption" color={c.textMuted}>
            {destination.categoryLabel}, {destination.floorLabel}
          </T>
        </View>
        <IconButton
          icon="close"
          label="Close"
          size={34}
          tone="sunken"
          onPress={back}
        />
      </View>
      {distances.has(destination.id) && (
        <T v="callout" color={c.textMuted}>
          <T v="callout" weight="600" color={c.text}>
            {formatDuration(distances.get(destination.id)! / WALK_SPEED)}
          </T>{' '}
          walk from {origin.label},{' '}
          {formatDistance(distances.get(destination.id)!)}
        </T>
      )}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Button
          label="Directions"
          icon="navigate"
          grow
          onPress={() => preview(destination.id)}
        />
        <IconButton
          icon="bookmark"
          label={isSaved(destination.id) ? 'Remove from saved' : 'Save'}
          tone="sunken"
          size={52}
          active={isSaved(destination.id)}
          onPress={() => toggleSave(destination.id)}
        />
        <IconButton
          icon="share"
          label="Share"
          tone="sunken"
          size={52}
          onPress={() =>
            void Share.share({
              message: `${destination.name} at ${bundle.summary.name}: ${shareLink(venueId)}`,
            })
          }
        />
      </View>
      {bundle.content.places[destination.id]?.description && (
        <T v="body" color={c.textMuted}>
          {bundle.content.places[destination.id]!.description!}
        </T>
      )}
      <View>
        {bundle.content.places[destination.id]?.hours && (
          <Detail
            icon="clock"
            text={
              openingNow(bundle.content.places[destination.id]!.hours)!.text
            }
          />
        )}
        {bundle.content.places[destination.id]?.accessible && (
          <Detail icon="accessible" text="Step-free access" />
        )}
      </View>
    </View>
  );

  const routeSheet = destination && (
    <View style={{ gap: 14 }}>
      <View style={{ paddingHorizontal: 20, gap: 10 }}>
        <View
          style={{ backgroundColor: c.sunken, borderRadius: 16, padding: 4 }}
        >
          <Tap
            accessibilityLabel={`From ${origin.label}. Change the start`}
            accessibilityState={{ expanded: pickingStart }}
            onPress={() => setPickingStart((v) => !v)}
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
              padding: 10,
            }}
          >
            <View
              style={{
                width: 14,
                height: 14,
                borderRadius: 7,
                borderWidth: 3.5,
                borderColor: c.accent,
                marginHorizontal: 5,
              }}
            />
            <View style={{ flex: 1 }}>
              <T v="caption" color={c.textSubtle}>
                From
              </T>
              <T v="callout" weight="600" lines={1}>
                {origin.label}
              </T>
            </View>
            <Icon
              name={pickingStart ? 'up' : 'down'}
              size={18}
              color={c.textMuted}
            />
          </Tap>
          <View
            style={{ height: 1, backgroundColor: c.line, marginLeft: 46 }}
          />
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
              padding: 10,
            }}
          >
            <View style={{ width: 24, alignItems: 'center' }}>
              <Icon
                name="turn-arrive"
                size={20}
                color={catColor(destination.category)}
                stroke={2.4}
              />
            </View>
            <View style={{ flex: 1 }}>
              <T v="caption" color={c.textSubtle}>
                To
              </T>
              <T v="callout" weight="600" lines={1}>
                {destination.name}
              </T>
            </View>
          </View>
        </View>
        {pickingStart ? (
          <View style={{ gap: 2 }}>
            {liveStart && (
              <Tap
                onPress={() => {
                  setUseLiveStart(true);
                  setPickingStart(false);
                }}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  paddingVertical: 10,
                }}
              >
                <Badge icon="locate" color={c.accent} size={34} />
                <View style={{ flex: 1 }}>
                  <T v="callout" weight="600">
                    Your location
                  </T>
                  <T v="caption" color={c.textSubtle}>
                    Live, follows you as you walk
                  </T>
                </View>
              </Tap>
            )}
            {live.canLocate && (
              <Tap
                disabled={locating === 'busy'}
                onPress={() => {
                  setPickingStart(false);
                  findMe();
                }}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 12,
                  paddingVertical: 10,
                }}
              >
                <Badge icon="beacon" color={c.accent} size={34} />
                <View style={{ flex: 1 }}>
                  <T v="callout" weight="600">
                    {locating === 'busy'
                      ? 'Listening for beacons…'
                      : 'Find me with venue beacons'}
                  </T>
                  {locateNote ? (
                    <T v="caption" color={c.danger}>
                      {locateNote}
                    </T>
                  ) : (
                    <T v="caption" color={c.textSubtle}>
                      Hold still for about 6 seconds
                    </T>
                  )}
                </View>
                {locating === 'busy' && (
                  <ActivityIndicator color={c.accentText} />
                )}
              </Tap>
            )}
            <Tap
              onPress={beginPick}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 12,
                paddingVertical: 10,
              }}
            >
              <Badge icon="pin" color={c.accent} size={34} />
              <View style={{ flex: 1 }}>
                <T v="callout" weight="600">
                  Choose on the map
                </T>
                <T v="caption" color={c.textSubtle}>
                  Tap where you are, and which way you face
                </T>
              </View>
            </Tap>
            <Tap
              onPress={() => router.push('/scan')}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 12,
                paddingVertical: 10,
              }}
            >
              <Badge icon="qr" color={c.text} size={34} />
              <T v="callout" weight="600">
                Scan a TURN code to start here
              </T>
            </Tap>
            {starts
              .filter((s) => s.key !== `p:${destination.id}`)
              .map((s) => (
                <Tap
                  key={s.key}
                  onPress={() => {
                    setStart(s);
                    setUseLiveStart(false);
                    setPickingStart(false);
                  }}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 12,
                    paddingVertical: 9,
                  }}
                >
                  <Icon
                    name={
                      s.kind === 'marker'
                        ? 'qr'
                        : s.kind === 'entrance'
                          ? 'exit'
                          : 'pin'
                    }
                    size={20}
                    color={s.key === start.key ? c.accentText : c.textMuted}
                  />
                  <T
                    v="callout"
                    color={s.key === start.key ? c.accentText : c.text}
                    weight={s.key === start.key ? '600' : '400'}
                  >
                    {s.label}
                  </T>
                </Tap>
              ))}
          </View>
        ) : route ? (
          <>
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
            >
              <View style={{ flex: 1 }}>
                <T v="display" color={c.success} style={{ fontSize: 30 }}>
                  {formatDuration(route.distanceMetres / WALK_SPEED)}
                </T>
                <T v="caption" color={c.textMuted}>
                  {formatDistance(route.length)}, arrive{' '}
                  {arrivalClock(route.distanceMetres / WALK_SPEED)}
                </T>
              </View>
              <Button
                label="Start"
                icon="navigate"
                onPress={() => startGuidance()}
                style={{ paddingHorizontal: 26 }}
              />
            </View>
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
            >
              <Chip
                label="Preview"
                icon="play"
                onPress={() => startGuidance('demo')}
              />
              <Chip
                label="Step-free"
                icon="accessible"
                selected={stepFree}
                onPress={() => setStepFree((v) => !v)}
              />
              {route.legs.length > 1 && (
                <T
                  v="caption"
                  color={c.textSubtle}
                  lines={1}
                  style={{ flex: 1, textAlign: 'right' }}
                >
                  {route.legs
                    .map((l) => floorLabel(l.floorId))
                    .filter((x, i, all) => x !== all[i - 1])
                    .join(', then ')}
                </T>
              )}
            </View>
            {!liveAvailability.available && Platform.OS !== 'web' && (
              <T v="caption" color={c.textSubtle}>
                {liveAvailability.reason ??
                  'Your position cannot be followed here yet.'}{' '}
                Start shows each turn; tap to move on.
              </T>
            )}
          </>
        ) : (
          <T v="callout" color={c.danger}>
            {stepFree
              ? 'No step-free route found. Turn off step-free to see other routes.'
              : 'No route found to this place.'}
          </T>
        )}
      </View>
      {route && !pickingStart && (
        <View>
          <Section title="Directions" />
          {route.steps.map((s, i) => (
            <View
              key={i}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 14,
                paddingHorizontal: 20,
                paddingVertical: 10,
              }}
            >
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 10,
                  backgroundColor: c.sunken,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon
                  name={stepIcon(s.kind)}
                  size={20}
                  color={c.text}
                  stroke={2.3}
                />
              </View>
              <View style={{ flex: 1 }}>
                <T v="callout">{s.text}</T>
                {s.distance > 0 && (
                  <T v="caption" color={c.textSubtle}>
                    {formatDistance(s.distance)}
                  </T>
                )}
              </View>
            </View>
          ))}
        </View>
      )}
    </View>
  );

  // Remaining routing cost, so stairs and lifts count towards the time estimate.
  const remaining = route
    ? Math.max(
        0,
        route.distanceMetres * (1 - walked / Math.max(0.01, route.length)),
      )
    : 0;
  // The map is memoised: hand it the same callbacks on every render (they read the latest state
  // through a ref), or every position update re-renders the whole map with the screen.
  const mapTap = useRef<((p: P) => void) | undefined>(undefined);
  mapTap.current = pick
    ? pickTap
    : mode.kind === 'navigate' &&
        guidance === 'live' &&
        livePhase === 'tracking'
      ? (p) => {
          const apply = () => {
            live.correct(p);
            setFollow(true);
          };
          if (Platform.OS === 'web') {
            if (globalThis.confirm?.('Set your position here?')) apply();
          } else
            Alert.alert(
              'Set your position here?',
              'Use this when the dot is clearly in the wrong place.',
              [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Set position', onPress: apply },
              ],
            );
        }
      : undefined;
  const mapTapNow = mapTap.current !== undefined;
  const onMapTap = useCallback((p: P) => mapTap.current?.(p), []);
  const onGesture = useCallback((isTurned?: boolean) => {
    lastGesture.current = Date.now();
    setFollow(false);
    setTurned(isTurned ?? true);
  }, []);
  // Kept as one value between renders so the map does not redraw its markers every update.
  const transitionMarkers = useMemo(() => {
    if (!route || !shownLeg) return [];
    const out: {
      key: string;
      x: number;
      y: number;
      text: string;
      icon: string;
    }[] = [];
    const next = route.legs[shownLegIndex + 1];
    const prev = route.legs[shownLegIndex - 1];
    const end = shownLeg.points.at(-1)!;
    if (next)
      out.push({
        key: 'next',
        x: end.x,
        y: end.y,
        text: `To ${floorLabel(next.floorId)}`,
        icon: 'stairs',
      });
    if (prev)
      out.push({
        key: 'prev',
        x: shownLeg.points[0]!.x,
        y: shownLeg.points[0]!.y,
        text: `From ${floorLabel(prev.floorId)}`,
        icon: 'stairs',
      });
    return out;
    // floorLabel only reads pkg.
  }, [route, shownLeg, shownLegIndex, pkg]);
  return (
    <View
      role="main"
      style={{ flex: 1, backgroundColor: map.land, overflow: 'hidden' }}
    >
      <View
        style={StyleSheet.absoluteFill}
        accessibilityLabel={`Map of ${bundle.summary.name}, ${floor.label}. The places panel lists everything on it.`}
      >
        <VenueMap3D
          scene={scene}
          georef={georef}
          insets={mapInsets}
          selectedPlace={
            destination && destination.floorId === floorId ? destination : null
          }
          route={shownLeg?.points ?? null}
          markers={transitionMarkers}
          walked={
            mode.kind === 'navigate' || mode.kind === 'arrived'
              ? Math.max(0, walked - (shownLeg?.offset ?? 0))
              : 0
          }
          routeStart={
            mode.kind === 'route' && origin.floorId === floorId
              ? origin.point
              : null
          }
          user={user}
          liveDot={liveDot}
          liveVisible={showLive}
          openRooms={openRooms}
          selectionStyle={mode.kind === 'place' ? 'lift' : 'floor'}
          followCamera={followCam}
          flat={flat}
          overviewBearing={overviewUp}
          reduceMotion={reduceMotion}
          onDotTap={live.running && !pick ? openWhere : undefined}
          command={command}
          follow={(navigating || live.running) && follow}
          onSelect={select}
          onCenterChange={pick?.stage === 'where' ? setMapCenter : undefined}
          onMapTap={mapTapNow ? onMapTap : undefined}
          onGesture={onGesture}
        />
      </View>
      {prefs.smoothnessMeter && (
        <SmoothnessMeter
          venueId={venueId}
          positioning={live.workTiming}
          top={insets.top + 2}
        />
      )}
      {pick?.stage === 'where' && (
        // The pin stays still; the map moves under it. Its tip is the chosen spot.
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top:
              mapInsets.top + (H - mapInsets.top - mapInsets.bottom) / 2 - 52,
            alignItems: 'center',
          }}
        >
          <View
            style={[
              {
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: palette.dot,
                borderWidth: 3,
                borderColor: '#FFFFFF',
                alignItems: 'center',
                justifyContent: 'center',
              },
              shadow('floating', dark),
            ]}
          >
            <View
              style={{
                width: 12,
                height: 12,
                borderRadius: 6,
                backgroundColor: '#FFFFFF',
              }}
            />
          </View>
          <View
            style={{ width: 3, height: 10, backgroundColor: palette.dot }}
          />
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: palette.dot,
              borderWidth: 2,
              borderColor: '#FFFFFF',
            }}
          />
        </View>
      )}

      {/* Top: search, categories / navigation banner */}
      {pick ? (
        <Animated.View
          entering={FadeInUp.duration(280)}
          style={[
            {
              position: 'absolute',
              top: insets.top + 8,
              left: 12,
              right: 12,
              borderRadius: 22,
              padding: 16,
              backgroundColor: c.text,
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
              borderRadius: 22,
              backgroundColor: c.accent,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Icon
              name={pick.stage === 'where' ? 'pin' : 'navigate'}
              size={22}
              color="#FFFFFF"
              stroke={2.2}
            />
          </View>
          <View style={{ flex: 1 }}>
            <T v="callout" weight="600" color={c.background}>
              {pick.stage === 'where'
                ? 'Move the map to where you are'
                : 'Which way are you facing?'}
            </T>
            <T v="caption" color={dark ? 'rgba(11,18,32,0.66)' : '#B9BFCA'}>
              {pick.stage === 'where'
                ? `On ${floor.label}. Drag and zoom until the pin is on your spot.`
                : 'Tap a point straight ahead of you. Skip if you are not sure.'}
            </T>
          </View>
        </Animated.View>
      ) : atFloorChange && nextLeg ? (
        <Animated.View
          entering={FadeInUp.duration(320)}
          style={[
            {
              position: 'absolute',
              top: insets.top + 8,
              left: 12,
              right: 12,
              borderRadius: 22,
              padding: 16,
              gap: 12,
              backgroundColor: c.accent,
            },
            shadow('floating', dark),
          ]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <Icon name="stairs" size={36} color="#FFFFFF" stroke={2.4} />
            <View style={{ flex: 1 }}>
              <T v="headline" color="#FFFFFF">
                {route?.steps.find(
                  (s) => s.kind === 'level-up' || s.kind === 'level-down',
                )?.text ?? `Go to ${floorLabel(nextLeg.floorId)}`}
              </T>
              <T v="caption" color="#FFFFFF">
                {floorSense.barometer
                  ? 'The map follows you to the new floor. Tap below if it does not.'
                  : 'Tap when you are there.'}
              </T>
            </View>
          </View>
          <Button
            label={`I'm on ${floorLabel(nextLeg.floorId)}`}
            kind="secondary"
            size="md"
            onPress={() => {
              floorSense.confirm(nextLeg.floorId);
              continueOnNextFloor();
            }}
          />
        </Animated.View>
      ) : navLive && livePhase !== 'tracking' ? (
        <Animated.View
          entering={FadeInUp.duration(320)}
          style={[
            {
              position: 'absolute',
              top: insets.top + 8,
              left: 12,
              right: 12,
              borderRadius: 22,
              padding: 16,
              gap: 10,
              backgroundColor: livePhase === 'stopped' ? c.surface : c.text,
            },
            shadow('floating', dark),
          ]}
        >
          {livePhase === 'stopped' ? (
            <>
              <T v="callout" weight="600" color={c.danger}>
                Live position stopped
              </T>
              <T v="caption" color={c.textMuted}>
                {live.state?.message || 'The motion sensors are unavailable.'}
              </T>
              <Button
                label="Continue step by step"
                size="md"
                kind="secondary"
                onPress={() => {
                  live.stop();
                  setGuidance('steps');
                }}
              />
            </>
          ) : (
            <View
              style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}
            >
              <View
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  backgroundColor: c.accent,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <T v="headline" color="#FFFFFF">
                  {String(Math.max(1, live.state?.settling ?? 4))}
                </T>
              </View>
              <View style={{ flex: 1 }}>
                <T v="callout" weight="600" color={c.background}>
                  {origin.headingRad != null
                    ? 'Face the way you marked'
                    : 'Face along the blue line'}
                </T>
                <T v="caption" color={dark ? 'rgba(11,18,32,0.66)' : '#B9BFCA'}>
                  Hold the phone in front of you, screen up, and stay still for
                  a moment.
                </T>
              </View>
            </View>
          )}
        </Animated.View>
      ) : mode.kind === 'navigate' && route && next ? (
        <Animated.View
          entering={FadeInUp.duration(320)}
          style={{
            position: 'absolute',
            top: insets.top + 8,
            left: 12,
            right: 12,
            gap: 6,
          }}
        >
          <View
            style={[
              {
                backgroundColor: c.accent,
                borderRadius: 22,
                padding: 16,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 14,
              },
              shadow('floating', dark),
            ]}
          >
            <Animated.View key={`i${current}`} entering={FadeIn.duration(250)}>
              <Icon
                name={stepIcon(next.kind)}
                size={40}
                color="#FFFFFF"
                stroke={2.6}
              />
            </Animated.View>
            <Animated.View
              key={`t${current}`}
              entering={FadeInDown.duration(260)}
              style={{ flex: 1 }}
            >
              <T v="title" color="#FFFFFF" digits>
                {formatDistance(Math.max(0, next.along - walked))}
              </T>
              <T v="callout" color="#FFFFFF" lines={3}>
                {next.text}
              </T>
            </Animated.View>
          </View>
          {route.steps[current + 2] && (
            <Animated.View
              key={`n${current}`}
              entering={FadeIn.duration(300)}
              style={{
                alignSelf: 'flex-start',
                backgroundColor: c.accentPressed,
                borderRadius: 14,
                paddingHorizontal: 12,
                paddingVertical: 7,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <T v="caption" color="#FFFFFF">
                Then
              </T>
              <Icon
                name={stepIcon(route.steps[current + 2]!.kind)}
                size={16}
                color="#FFFFFF"
                stroke={2.4}
              />
            </Animated.View>
          )}
          {routeAlert && (
            <Animated.View
              entering={FadeInDown.duration(220)}
              accessibilityLiveRegion="polite"
              style={[
                {
                  alignSelf: 'flex-start',
                  backgroundColor: c.warning,
                  borderRadius: 14,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                },
                shadow('floating', dark),
              ]}
            >
              <Icon
                name={routeAlert === 'back' ? stepIcon('u-turn') : 'navigate'}
                size={16}
                color="#FFFFFF"
                stroke={2.4}
              />
              <T v="caption" weight="600" color="#FFFFFF">
                {routeAlert === 'back'
                  ? 'Turn around: your destination is the other way'
                  : 'Off the route: finding a new one…'}
              </T>
            </Animated.View>
          )}
        </Animated.View>
      ) : mode.kind !== 'arrived' && mode.kind !== 'navigate' ? (
        <View
          style={{
            position: 'absolute',
            top: insets.top + 8,
            left: 0,
            right: 0,
            gap: 10,
          }}
        >
          <View
            style={[
              {
                marginHorizontal: 12,
                height: 52,
                borderRadius: 26,
                backgroundColor: c.surface,
                flexDirection: 'row',
                alignItems: 'center',
                paddingLeft: 6,
                paddingRight: 6,
              },
              shadow('floating', dark),
            ]}
          >
            <Tap
              onPress={back}
              accessibilityLabel="Back"
              style={{
                width: 44,
                height: 44,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon name="back" size={21} color={c.text} stroke={2.2} />
            </Tap>
            <TextInput
              ref={input}
              value={
                mode.kind === 'place' || mode.kind === 'route'
                  ? (destination?.name ?? '')
                  : query
              }
              onChangeText={(t) => {
                setQuery(t);
                if (mode.kind !== 'search') setMode({ kind: 'search' });
              }}
              onFocus={() => {
                if (mode.kind === 'place' || mode.kind === 'route')
                  setQuery('');
                setMode({ kind: 'search' });
                setSheetIndex(2);
              }}
              onSubmitEditing={() => results[0] && select(results[0].id)}
              placeholder={`Search ${bundle.summary.name}`}
              placeholderTextColor={c.textSubtle}
              accessibilityLabel={`Search ${bundle.summary.name}`}
              maxFontSizeMultiplier={1.4}
              returnKeyType="search"
              style={{
                flex: 1,
                height: 50,
                fontFamily: F.medium,
                fontSize: 16,
                color: c.text,
                paddingHorizontal: 4,
                outlineWidth: 0,
                // react-native-web: no browser focus ring inside the pill.
                ...(Platform.OS === 'web'
                  ? ({ outlineStyle: 'none' } as object)
                  : null),
              }}
            />
            {(query.length > 0 || mode.kind !== 'browse') &&
            mode.kind !== 'route' ? (
              <Tap
                onPress={back}
                accessibilityLabel="Clear"
                style={{
                  width: 44,
                  height: 44,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon name="close" size={19} color={c.textMuted} />
              </Tap>
            ) : (
              <Tap
                onPress={() => router.push('/scan')}
                accessibilityLabel="Scan a TURN code"
                style={{
                  width: 44,
                  height: 44,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Icon name="qr" size={20} color={c.text} />
              </Tap>
            )}
          </View>
          {mode.kind === 'browse' && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ paddingHorizontal: 12, gap: 8 }}
            >
              {categoriesHere.map((k) => (
                <View key={k}>
                  <Chip
                    floating
                    label={placeCategories[k].label}
                    icon={placeCategories[k].icon}
                    iconColor={catColor(k)}
                    onPress={() => {
                      setCategory(k);
                      setMode({ kind: 'search' });
                      setSheetIndex(2);
                    }}
                  />
                </View>
              ))}
            </ScrollView>
          )}
          {(locating === 'busy' ||
            locateNote !== null ||
            (live.running && livePhase !== 'tracking') ||
            livePhase === 'stopped') && (
            <Animated.View
              entering={FadeIn.duration(250)}
              style={[
                {
                  alignSelf: 'center',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  minHeight: 34,
                  maxWidth: W - 48,
                  borderRadius: 17,
                  backgroundColor: c.surface,
                },
                shadow('floating', dark),
              ]}
            >
              {(livePhase === 'stopped' || locateNote) &&
              locating !== 'busy' ? (
                <Icon name="close" size={14} color={c.danger} />
              ) : (
                <ActivityIndicator size="small" color={c.accentText} />
              )}
              <T v="caption" weight="600" lines={2}>
                {locating === 'busy'
                  ? 'Finding you with venue beacons…'
                  : locateNote
                    ? locateNote
                    : livePhase === 'stopped'
                      ? live.state?.message || 'Live position stopped'
                      : 'Starting live position. Hold the phone in front of you'}
              </T>
            </Animated.View>
          )}
          {live.running &&
            livePhase === 'tracking' &&
            showLive &&
            !navigating &&
            locating !== 'busy' &&
            locateNote === null && (
              <RoughLocationChip
                dot={liveDot}
                onPress={openWhere}
                maxWidth={W - 48}
              />
            )}
        </View>
      ) : null}

      {nudge && nudgePlace && !pick && (
        <Animated.View
          entering={FadeInUp.duration(260)}
          exiting={FadeOut.duration(180)}
          style={[
            {
              position: 'absolute',
              left: 12,
              right: 12,
              top: mapInsets.top + (navigating ? 34 : 8),
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              padding: 12,
              paddingRight: 8,
              borderRadius: 20,
              backgroundColor: c.surface,
            },
            shadow('floating', dark),
          ]}
        >
          <Tap
            accessibilityRole="button"
            accessibilityLabel={`Offer: ${nudge.title} at ${nudgePlace.name}`}
            scaleTo={0.985}
            onPress={() => {
              track({
                venueId,
                type: 'offer_opened',
                placeId: nudge.placeId,
                query: nudge.id,
              });
              setNudge(null);
              // While being guided the walker keeps their route; otherwise open the place.
              if (!navigating) select(nudge.placeId);
            }}
            style={{
              flex: 1,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <Badge
              icon={nudgePlace.icon}
              color={catColor(nudgePlace.category)}
              size={40}
            />
            <View style={{ flex: 1 }}>
              <T v="callout" weight="600" lines={1}>
                {nudge.title}
              </T>
              <T v="caption" color={c.textMuted} lines={2}>
                {[
                  nudge.text,
                  `${nudgePlace.name}${
                    here
                      ? `, ${formatDistance(
                          Math.hypot(
                            nudgePlace.x - here.x,
                            nudgePlace.y - here.y,
                          ),
                        )}`
                      : ''
                  }`,
                ]
                  .filter(Boolean)
                  .join(', ')}
              </T>
            </View>
          </Tap>
          <IconButton
            icon="close"
            label="Dismiss this offer"
            tone="sunken"
            size={34}
            onPress={() => {
              track({
                venueId,
                type: 'offer_dismissed',
                placeId: nudge.placeId,
                query: nudge.id,
              });
              setNudge(null);
            }}
          />
        </Animated.View>
      )}

      {positionNote && !pick && (
        <Animated.View
          entering={FadeIn.duration(200)}
          exiting={FadeOut.duration(300)}
          pointerEvents="none"
          accessibilityLiveRegion="polite"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: sheetVisible + (navigating && !follow ? 70 : 14),
            alignItems: 'center',
          }}
        >
          <View
            style={[
              {
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                height: 36,
                paddingHorizontal: 14,
                borderRadius: 18,
                backgroundColor: c.text,
              },
              shadow('floating', dark),
            ]}
          >
            <Icon name="locate" size={15} color={c.background} />
            <T v="caption" weight="600" color={c.background}>
              Position updated
            </T>
          </View>
        </Animated.View>
      )}

      {navigating && !follow && !pick && (
        <Animated.View
          entering={FadeInDown.duration(220)}
          exiting={FadeOut.duration(160)}
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: sheetVisible + 14,
            alignItems: 'center',
          }}
          pointerEvents="box-none"
        >
          <Tap
            accessibilityRole="button"
            accessibilityLabel="Re-centre the map on your position"
            onPress={() => {
              haptic('tap');
              if (at && at.floorId !== floorId) setFloorId(at.floorId);
              setFollow(true);
            }}
            style={[
              {
                height: 44,
                paddingHorizontal: 18,
                borderRadius: 22,
                backgroundColor: c.accent,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
              },
              shadow('floating', dark),
            ]}
          >
            <Icon name="navigate" size={16} color={c.onAccent} />
            <T v="callout" weight="600" color={c.onAccent}>
              Re-centre
            </T>
          </Tap>
        </Animated.View>
      )}

      {/* Floating map controls: they ride on the sheet and fade once it covers the map */}
      {mode.kind !== 'arrived' && (
        <Animated.View
          pointerEvents={
            mode.kind !== 'navigate' && !pick && sheetVisible > H * 0.5
              ? 'none'
              : 'box-none'
          }
          aria-hidden={
            mode.kind !== 'navigate' && !pick && sheetVisible > H * 0.5
          }
          style={[
            {
              position: 'absolute',
              right: 12,
              bottom: 0,
              gap: 10,
              alignItems: 'center',
            },
            riding,
          ]}
        >
          {turned && !((navigating || live.running) && follow) && (
            <Animated.View
              entering={FadeIn.duration(160)}
              exiting={FadeOut.duration(140)}
            >
              <IconButton
                icon="compass"
                label="Turn the map upright"
                size={46}
                onPress={() => {
                  setTurned(false);
                  camera({ kind: 'reset-bearing' });
                }}
              />
            </Animated.View>
          )}
          {multiFloor && (
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel="Floor"
              style={[
                {
                  backgroundColor: c.surface,
                  borderRadius: 23,
                  overflow: 'hidden',
                },
                shadow('floating', dark),
              ]}
            >
              {floors.map((f) => {
                const on = f.id === floorId;
                return (
                  <Tap
                    key={f.id}
                    scaleTo={0.92}
                    accessibilityRole="radio"
                    accessibilityLabel={f.label}
                    accessibilityState={{ selected: on }}
                    aria-checked={on}
                    onPress={() => {
                      if (on) return;
                      haptic('tap');
                      setFloorId(f.id);
                      if (mode.kind === 'navigate') setFollow(false);
                    }}
                    style={{
                      width: 46,
                      height: 46,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <View
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 19,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: on ? c.text : 'transparent',
                      }}
                    >
                      <T
                        v="caption"
                        weight="700"
                        fixed
                        color={on ? c.background : c.textMuted}
                      >
                        {shortFloor(f.label, f.level)}
                      </T>
                    </View>
                  </Tap>
                );
              })}
            </View>
          )}
          {zoomButtons && (
            <View
              style={[
                {
                  backgroundColor: c.surface,
                  borderRadius: 23,
                  overflow: 'hidden',
                },
                shadow('floating', dark),
              ]}
            >
              {(
                [
                  ['plus', 'Zoom in', 0.8],
                  ['minus', 'Zoom out', -0.8],
                ] as const
              ).map(([icon, label, by]) => (
                <Tap
                  key={icon}
                  scaleTo={0.92}
                  accessibilityLabel={label}
                  onPress={() => camera({ kind: 'zoom', by })}
                  style={{
                    width: 46,
                    height: 46,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Icon name={icon} size={20} color={c.text} stroke={2.2} />
                </Tap>
              ))}
            </View>
          )}
          <Tap
            accessibilityLabel={
              flat ? '3D: show the map in 3D' : '2D: show a flat map'
            }
            scaleTo={0.92}
            onPress={() => {
              haptic('tap');
              setFlat(!flat);
            }}
            style={[
              {
                width: 46,
                height: 46,
                borderRadius: 23,
                backgroundColor: c.surface,
                alignItems: 'center',
                justifyContent: 'center',
              },
              shadow('floating', dark),
            ]}
          >
            <T v="caption" weight="700" fixed>
              {flat ? '3D' : '2D'}
            </T>
          </Tap>
          <IconButton
            icon="locate"
            label={
              live.running || navigating
                ? follow
                  ? 'Show whole floor'
                  : 'Show my position'
                : 'Find me'
            }
            size={46}
            active={(navigating || live.running) && follow}
            onPress={() => {
              if (live.running && liveFloor) {
                if (follow && !navigating) {
                  setFollow(false);
                  camera({ kind: 'fit' });
                } else {
                  setFloorId(liveFloor);
                  setFollow(true);
                }
              } else if (navigating) setFollow(true);
              else if (live.canLocate && locating !== 'busy') findMe();
              // Nothing can find the walker here: let them say where they are.
              else if (!live.canLocate && !pick) beginPick();
            }}
          />
        </Animated.View>
      )}

      {/* Bottom */}
      {pick ? (
        <Animated.View
          entering={FadeInDown.duration(280)}
          style={[
            {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              paddingBottom: insets.bottom + 14,
              paddingTop: 16,
              paddingHorizontal: 20,
              backgroundColor: c.surface,
              borderTopLeftRadius: 26,
              borderTopRightRadius: 26,
              gap: 12,
            },
            shadow('sheet', dark),
          ]}
        >
          <T v="caption" color={pick.error ? c.danger : c.textMuted} lines={2}>
            {pick.error ??
              (pick.stage === 'where'
                ? mapCenter
                  ? `Pin in ${roomNameAt(pkg, floorId, mapCenter) ?? 'this spot'}: your blue dot starts here.`
                  : 'Move the map to place the pin.'
                : pick.heading === null
                  ? 'No direction yet: TURN will assume you face along the route.'
                  : 'Direction set - tap again to change it.')}
          </T>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            {pick.stage === 'where' ? (
              <>
                <Button
                  label="Cancel"
                  kind="secondary"
                  size="md"
                  grow
                  onPress={() => setPick(null)}
                />
                <Button
                  label="Set here"
                  size="md"
                  grow
                  disabled={!mapCenter}
                  onPress={confirmWhere}
                />
              </>
            ) : (
              <>
                <Button
                  label="Skip"
                  kind="secondary"
                  size="md"
                  grow
                  onPress={() => finishPick(null)}
                />
                <Button
                  label="Use this direction"
                  size="md"
                  grow
                  disabled={pick.heading === null}
                  onPress={() => finishPick(pick.heading)}
                />
              </>
            )}
          </View>
        </Animated.View>
      ) : mode.kind === 'navigate' && route ? (
        <Animated.View
          entering={FadeInDown.duration(320)}
          style={[
            {
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              paddingBottom: insets.bottom + 14,
              paddingTop: 16,
              paddingHorizontal: 20,
              backgroundColor: c.surface,
              borderTopLeftRadius: 26,
              borderTopRightRadius: 26,
              gap: 12,
            },
            shadow('sheet', dark),
          ]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            <View style={{ flex: 1 }}>
              <T v="title" color={c.success} digits>
                {formatDuration(remaining / WALK_SPEED)}
              </T>
              <T v="caption" color={c.textMuted}>
                {formatDistance(remaining)}, arrive{' '}
                {arrivalClock(remaining / WALK_SPEED)}
                {guidance === 'demo'
                  ? ' (preview)'
                  : guidance === 'live' && (liveSigma ?? 0) > 4
                    ? ' (approximate)'
                    : ''}
              </T>
            </View>
            {guidance === 'steps' && (
              <>
                <IconButton
                  icon="back"
                  label="Previous step"
                  tone="sunken"
                  size={46}
                  onPress={() => setStepIndex((i) => Math.max(0, i - 1))}
                />
                <IconButton
                  icon="forward"
                  label="Next step"
                  tone="accent"
                  size={46}
                  onPress={() =>
                    setStepIndex((i) => Math.min(route.steps.length - 1, i + 1))
                  }
                />
              </>
            )}
            <IconButton
              icon={prefs.voice ? 'volume' : 'mute'}
              label={
                prefs.voice
                  ? 'Turn spoken directions off'
                  : 'Turn spoken directions on'
              }
              tone="sunken"
              size={42}
              onPress={() => {
                haptic('tap');
                setPrefs({ voice: !prefs.voice });
              }}
            />
            <Button label="End" kind="danger" size="md" onPress={end} />
          </View>
          <Progress value={route.length ? walked / route.length : 0} />
        </Animated.View>
      ) : mode.kind === 'arrived' && destination ? (
        <Arrived name={destination.name} onDone={end} bottom={insets.bottom} />
      ) : (
        <Sheet
          contentKey={mode.kind === 'place' ? mode.placeId : mode.kind}
          label={
            mode.kind === 'browse'
              ? 'Places panel'
              : mode.kind === 'search'
                ? 'Search results panel'
                : mode.kind === 'place'
                  ? 'Place details panel'
                  : 'Route panel'
          }
          height={fullSheet}
          visible={covered}
          snaps={snaps}
          index={Math.min(sheetIndex, snaps.length - 1)}
          onIndex={setSheetIndex}
          bottomInset={insets.bottom}
        >
          {mode.kind === 'browse'
            ? browseSheet
            : mode.kind === 'search'
              ? searchSheet
              : mode.kind === 'place'
                ? placeSheet
                : routeSheet}
        </Sheet>
      )}
      {confirmFix && !where && (
        <ConfirmLocationToast
          label={confirmFix.label}
          bottom={sheetVisible + 16}
          onYes={() => {
            sendFeedback(
              'confirmed',
              live.roomBelief()[0]?.name ?? null,
              liveDot.current(),
              confirmFix.before,
            );
            setConfirmFix(null);
          }}
          onNo={() => {
            setConfirmFix(null);
            openWhere();
          }}
        />
      )}
      {where && (
        <WhereAmISheet
          belief={where.belief}
          rooms={floorRooms}
          sigma={where.before?.sigma ?? null}
          canLocate={live.canLocate}
          onClose={() => setWhere(null)}
          onRoom={(r) => {
            const before = where.before;
            setWhere(null);
            if (!liveFloor) return;
            const sigma = Math.max(1, r.radius * 0.7);
            live.correct(r.centre, sigma);
            setFloorId(liveFloor);
            setFollow(true);
            sendFeedback('room', r.name, r.centre, before);
          }}
          onFindAgain={() => {
            const before = where.before;
            setWhere(null);
            findMe(false, (found) => {
              if (!found) return;
              sendFeedback('relocate', null, null, before);
              setConfirmFix({ label: 'Found you again', before });
            });
          }}
          onPointOnMap={() => {
            setWhere(null);
            beginPick();
          }}
        />
      )}
    </View>
  );
}

/** While browsing, the screen follows the dot only once it has moved this far (m). */
const BROWSE_MOVE_METRES = 0.3;

const PlaceRow = memo(function PlaceRow({
  place: p,
  multiFloor,
  hours,
  distance,
  onSelect,
}: {
  place: Place;
  multiFloor: boolean;
  hours: string | undefined;
  distance: number | undefined;
  onSelect: (placeId: string) => void;
}) {
  const { c } = useTheme();
  const status = openingNow(hours);
  return (
    <Tap
      accessibilityLabel={[
        p.name,
        p.floorLabel,
        status?.text,
        distance !== undefined
          ? `${formatDuration(distance / WALK_SPEED).replace('<', 'under ')} walk, ${formatDistance(distance)}`
          : null,
        p.categoryLabel,
      ]
        .filter(Boolean)
        .join(', ')}
      onPress={() => onSelect(p.id)}
      scaleTo={0.985}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        paddingHorizontal: 20,
        paddingVertical: 11,
      }}
    >
      <Badge icon={p.icon} color={catColor(p.category)} size={38} />
      <View style={{ flex: 1 }}>
        <T v="callout" weight="600" lines={1}>
          {p.name}
        </T>
        <T v="caption" color={c.textMuted} lines={1}>
          {[multiFloor ? p.floorLabel : p.categoryLabel, status?.text]
            .filter(Boolean)
            .join(', ')}
        </T>
      </View>
      {distance !== undefined && (
        <View style={{ alignItems: 'flex-end' }}>
          <T v="caption" weight="600">
            {formatDuration(distance / WALK_SPEED)}
          </T>
          <T v="caption" color={c.textSubtle}>
            {formatDistance(distance)}
          </T>
        </View>
      )}
    </Tap>
  );
});

/** A link that opens for anyone: the visitor web app, or the installed app where there is one. */
const shareLink = (venueId: string) => {
  const base = apiBase() ?? (Platform.OS === 'web' ? location.origin : null);
  return base
    ? `${base}/v/${encodeURIComponent(venueId)}`
    : `turnapp://venue/${encodeURIComponent(venueId)}`;
};

/** Compact floor button text: "G", "L1", "B1"… */
function shortFloor(label: string, level: number) {
  if (/ground/i.test(label) || level === 0) return 'G';
  const n = /(-?\d+)/.exec(label)?.[1];
  if (n) return level < 0 ? `B${Math.abs(Number(n))}` : `L${n}`;
  return level < 0 ? `B${-level}` : `L${level}`;
}

/** Nearest places listed before "Show all": a building can list a hundred. */
const LIST_FIRST = 25;

function Section({ title }: { title: string }) {
  const { c } = useTheme();
  return (
    <T
      v="callout"
      weight="600"
      color={c.textMuted}
      heading
      style={{ paddingHorizontal: 20, paddingTop: 18, paddingBottom: 6 }}
    >
      {title}
    </T>
  );
}

function Detail({ icon, text }: { icon: string; text: string }) {
  const { c } = useTheme();
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingVertical: 8,
      }}
    >
      <Icon name={icon} size={19} color={c.textMuted} />
      <T v="callout">{text}</T>
    </View>
  );
}

function Progress({ value }: { value: number }) {
  const { c } = useTheme();
  const w = useSharedValue(0);
  useEffect(() => {
    w.value = withTiming(Math.max(0, Math.min(1, value)), { duration: 480 });
  }, [value, w]);
  const a = useAnimatedStyle(() => ({ width: `${w.value * 100}%` }));
  return (
    <View
      style={{
        height: 4,
        borderRadius: 2,
        backgroundColor: c.sunken,
        overflow: 'hidden',
      }}
    >
      <Animated.View
        style={[{ height: 4, borderRadius: 2, backgroundColor: c.accent }, a]}
      />
    </View>
  );
}

function Arrived({
  name,
  onDone,
  bottom,
}: {
  name: string;
  onDone: () => void;
  bottom: number;
}) {
  const { c, dark } = useTheme();
  const ring = useSharedValue(0);
  const tick = useSharedValue(0);
  useEffect(() => {
    ring.value = withSpring(1, motion.spring.cheer);
    tick.value = withDelay(180, withTiming(1, { duration: 420 }));
  }, [ring, tick]);
  const ringStyle = useAnimatedStyle(() => ({
    transform: [{ scale: ring.value }],
    opacity: ring.value,
  }));
  const [p, setP] = useState(0);
  useEffect(() => {
    const start = Date.now() + 180;
    let raf = 0;
    const step = () => {
      const t = Math.min(1, Math.max(0, (Date.now() - start) / 420));
      setP(t);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <Animated.View
      entering={FadeInDown.springify().damping(18)}
      exiting={FadeOut}
      style={[
        {
          position: 'absolute',
          left: 12,
          right: 12,
          bottom: bottom + 12,
          backgroundColor: c.surface,
          borderRadius: 26,
          padding: 22,
          alignItems: 'center',
          gap: 10,
        },
        shadow('floating', dark),
      ]}
    >
      <Animated.View
        style={[
          {
            width: 64,
            height: 64,
            borderRadius: 32,
            backgroundColor: c.success,
            alignItems: 'center',
            justifyContent: 'center',
          },
          ringStyle,
        ]}
      >
        <Svg width={34} height={34} viewBox="0 0 24 24">
          <Path
            d="M5 12.5l4.5 4.5L19 7"
            stroke="#FFFFFF"
            strokeWidth={2.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
            strokeDasharray={[22, 22]}
            strokeDashoffset={22 * (1 - p)}
          />
        </Svg>
      </Animated.View>
      <T v="headline" center>
        You have arrived
      </T>
      <T v="callout" color={c.textMuted} center>
        {name}
      </T>
      <Button
        label="Done"
        onPress={onDone}
        style={{ alignSelf: 'stretch', marginTop: 6 }}
      />
    </Animated.View>
  );
}
