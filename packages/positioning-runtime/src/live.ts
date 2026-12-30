import { AppState, Platform } from 'react-native';
import type { Observation } from '@turn/contracts';
import {
  GUARDED_PDR_REVISION,
  headingNoiseFactorFor,
  MagneticMonitor,
  NavigationEngine,
  type BeaconPlacement,
  type BleTraceRecord,
  type FloorChangeConfig,
  type FloorLogEvent,
} from '@turn/positioning-core';
import type { VenuePackage } from '@turn/venue-model';
import {
  buildFusionMap,
  nearestAnchor,
  roomBelief,
  type P,
  type RoomBelief,
} from './assist-helpers';
import {
  AssistedTracker,
  type BeaconHealth,
  type TrackerEstimate,
} from './assisted-tracker';
import { bleBuildAvailable } from './ble';
import { TimingRing, type TimingSummary } from './performance';
import type { DeviceProfile } from './device-profile';
import { waitForForeground } from './sensors/foreground';
import { watchMagneticField } from './sensors/magnetometer';
import { startMotionSource } from './sensors/motion-source';
import { SettledStart } from './sensors/settled-start';

export type LivePhase =
  'idle' | 'starting' | 'settling' | 'tracking' | 'stopped';
export type LiveFix = {
  x: number;
  y: number;
  /** Display uncertainty (metres), never below the fusion floor. */
  sigma: number;
  headingRad: number | null;
  source: TrackerEstimate['source'];
  beaconsUsed: number;
};
export type LiveState = {
  phase: LivePhase;
  /** Seconds left before walking is tracked (hold still, face the route). */
  settling: number;
  fix: LiveFix | null;
  steps: number;
  message: string;
};
/**
 * How sure the start heading is (rad): the walker faced the route, marked their direction, the
 * phone's compass with this venue's learned north offset, or nothing is known (a full circle that
 * walls, doors and beacons narrow down while walking).
 */
export const START_HEADING_SIGMA = {
  route: 0.5,
  chosen: 0.3,
  compass: 0.5,
  unknown: Math.PI,
} as const;
/**
 * Share of the filter's hypotheses that start facing the opposite way (Plan 005 §7.2). "Facing
 * along the route" is an assumption people often break; a compass can be half a turn out near
 * steel; a direction the walker marked is trusted.
 */
export const START_FLIP_SHARE = {
  route: 0.25,
  chosen: 0,
  compass: 0.15,
  unknown: 0,
} as const;
export type LiveStart = {
  /** Where the start heading comes from (default: the route's first direction). */
  facing?: keyof typeof START_HEADING_SIGMA;
  /** Venue heading = this + the phone's yaw (rad); required for `facing: 'compass'`. */
  northOffset?: number;
  /** Start heading spread (rad), when the source knows better than the default for `facing`. */
  headingSigma?: number;
  /** Start position uncertainty (metres), larger for a beacon fix than for a tap. */
  sigma?: number;
  /** The route being followed on this floor (soft prior and display snapping). */
  route?: P[] | null;
};
/** The phone's heading in the venue frame, and what it says about the venue's north offset. */
export type LiveHeading = {
  /** Venue heading the walker faces (rad, +x counter-clockwise), null while unknown. */
  headingRad: number | null;
  /** Spread of the filter's heading correction (rad). */
  spreadRad: number;
  /** Venue heading minus phone yaw (rad): learn it once and later starts know the heading. */
  northOffset: number | null;
  /** Metres walked in this session, so callers only trust the offset after real walking. */
  walkedMetres: number;
  /** Where the start heading came from, and whether the settle cue has been given. */
  facing: NonNullable<LiveStart['facing']>;
  settled: boolean;
  /** Weight (0–1) of the "started facing the other way" hypothesis still alive, 0 when settled. */
  ambiguity: number;
  /** How disturbed the magnetic field is now (0 calm … 1 heavy), when the phone can tell. */
  magneticDisturbance: number;
};
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
export type LiveOptions = {
  venue: VenuePackage;
  floorId: string;
  /** Venue beacon layout. Without a measured referenceRssi a beacon is ignored by the fusion. */
  beacons: BeaconPlacement[];
  stepLengthMetres?: number;
  /** This phone's profile (ADR-0015): stride, radio window and RSSI offset prior. */
  profile?: DeviceProfile;
  save?: (trace: BleTraceRecord) => void;
  /** Beacons on other floors, heard only as floor hints. */
  otherFloorBeacons?: { tag: string; floorId: string }[];
  /** Hypotheses in the filter, from the phone's performance tier; the default when unset. */
  particles?: number;
};

/** Whether live positioning can run here, and why not. Feature-detected, never assumed. */
export function liveAvailability(
  venue: VenuePackage,
  floorId: string,
): { available: boolean; reason: string | null } {
  if (Platform.OS === 'web')
    return {
      available: false,
      reason: 'Live position needs the TURN app on a phone.',
    };
  if (!venue.anchors.some((a) => a.floorId === floorId))
    return {
      available: false,
      reason:
        'This venue needs at least one entry marker before live position can start.',
    };
  return { available: true, reason: null };
}

/**
 * Live positioning for TURN apps: walking sensors (step detection and heading) are the backbone,
 * the particle filter keeps the walker inside walkable space, and venue beacons correct drift when
 * a layout with reference RSSI is available. Starts from a known point (QR marker or chosen place).
 * Framework-free; screens subscribe to state.
 */
export class LivePositioning {
  private tracker: AssistedTracker | null = null;
  private engine: NavigationEngine | null = null;
  private stopMotion: (() => void) | null = null;
  private stopMagnetic: (() => void) | null = null;
  private magnetic: MagneticMonitor | null = null;
  private listeners = new Set<(s: LiveState) => void>();
  private abort: AbortController | null = null;
  private generation = 0;
  private state: LiveState = {
    phase: 'idle',
    settling: 0,
    fix: null,
    steps: 0,
    message: '',
  };
  private lastStepCount = 0;
  private route: P[] | null = null;
  private lastYaw: number | null = null;
  private facing: LiveStart['facing'] = 'route';
  private floorConfig: FloorChangeConfig | null = null;
  /** How long each motion event took to handle (step, filter update, listeners), in ms. */
  private readonly work = new TimingRing(600);

  constructor(private readonly options: LiveOptions) {}
  private get stepLength() {
    return (
      this.options.stepLengthMetres ??
      this.options.profile?.stepLengthMetres ??
      0.62
    );
  }

  get beaconCount() {
    return (
      this.tracker?.beaconCount ??
      this.options.beacons.filter((b) => b.referenceRssi !== undefined).length
    );
  }
  snapshot() {
    return this.state;
  }
  subscribe(listener: (s: LiveState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private set(patch: Partial<LiveState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  /**
   * Starts at `start` (venue metres). `headingRad` is the direction the walker faces while the
   * sensors settle (the first route segment, or one they marked), in the venue frame. The filter
   * treats it as approximate and lets walls and doors settle the rest in the first metres.
   */
  async start(start: P, headingRad: number, how: LiveStart = {}) {
    const facing =
      how.facing === 'compass' && how.northOffset === undefined
        ? 'unknown'
        : (how.facing ?? 'route');
    this.facing = facing;
    this.lastYaw = null;
    if (how.route !== undefined) this.route = how.route;
    this.stop();
    const token = ++this.generation;
    const { venue, floorId } = this.options;
    const availability = liveAvailability(venue, floorId);
    if (!availability.available)
      throw new Error(availability.reason ?? 'Live position is unavailable.');
    this.set({
      phase: 'starting',
      settling: 4,
      fix: null,
      steps: 0,
      message: 'Starting sensors…',
    });
    const tracker = new AssistedTracker({
      floorId,
      map: buildFusionMap(venue, floorId),
      placements: this.options.beacons.length
        ? {
            schemaVersion: 1,
            venueId: venue.venueId,
            venueRevision: venue.revision,
            deviceProfile: 'venue-layout',
            beacons: this.options.beacons,
          }
        : null,
      platform: Platform.OS === 'ios' ? 'ios' : 'android',
      save: this.options.save,
      // A walk without beacons still leaves a log (walking, fused path, pressure) when saving.
      venue: { venueId: venue.venueId, venueRevision: venue.revision },
      otherFloors: this.options.otherFloorBeacons,
      // iPhones range iBeacons about once a second: a longer window, two packets are enough.
      assist: {
        windowSeconds: this.options.profile?.scan.windowSeconds ?? 4,
        minPackets: this.options.profile?.scan.minPackets ?? 2,
        fusion: {
          ...(this.options.profile
            ? {
                rssiSigmaDb: 9,
                rssiTemper: 0.6,
                rssiGateSigmas: 2.5,
                rssiOffsetSigmaDb: 6,
                rssiOffsetPriorDb: this.options.profile.rssiOffsetDb,
              }
            : {}),
          ...(this.options.particles
            ? { particles: this.options.particles }
            : {}),
        },
      },
    });
    this.tracker = tracker;
    if (this.floorConfig) tracker.recordFloorConfig(this.floorConfig);
    tracker.subscribe((e) => {
      if (!e || token !== this.generation) return;
      this.set({
        fix: {
          x: e.x,
          y: e.y,
          sigma: e.displaySigmaMetres,
          headingRad: this.engine?.snapshot().pose?.headingRad ?? null,
          source: e.source,
          beaconsUsed: e.beaconsUsed,
        },
      });
    });
    tracker.setPosition(
      start.x,
      start.y,
      how.sigma ?? 1.2,
      how.headingSigma ?? START_HEADING_SIGMA[facing],
      START_FLIP_SHARE[facing],
    );
    // The compass is trusted less where the magnetic field is disturbed (steel, lifts).
    const magnetic = new MagneticMonitor();
    this.magnetic = magnetic;
    let doubted = false;
    void watchMagneticField((sample) => {
      if (token !== this.generation) return;
      const m = magnetic.update(sample);
      tracker.assist.fusion.setHeadingNoiseFactor(
        headingNoiseFactorFor(m.disturbance),
      );
      // A compass start taken in a disturbed spot gets a wider heading, once.
      if (
        !doubted &&
        facing === 'compass' &&
        this.state.phase === 'tracking' &&
        this.state.steps < 4 &&
        m.disturbance > 0.3
      ) {
        doubted = true;
        tracker.assist.fusion.spreadHeading(0.6 * m.disturbance);
      }
    }).then((stop) => {
      if (token !== this.generation) stop();
      else this.stopMagnetic = stop;
    });
    tracker.setRoute(this.route);
    // The step engine is anchored at the nearest venue anchor; the tracker turns its positions
    // into displacements from that point, so any start position works.
    const anchor = nearestAnchor(venue, floorId, start);
    const sessionId = `live-${Date.now()}`;
    const engine = new NavigationEngine(
      venue,
      sessionId,
      this.stepLength,
      GUARDED_PDR_REVISION,
      'resilient',
    );
    this.engine = engine;
    engine.consume({
      schemaVersion: 1,
      sessionId,
      source: 'known-anchor',
      timestampSeconds: 0,
      type: 'anchor',
      venueId: venue.venueId,
      venueRevision: venue.revision,
      anchorId: anchor.id,
    } satisfies Observation);
    tracker.syncRaw(anchor.position.x, anchor.position.y);
    if (bleBuildAvailable && tracker.beaconCount > 0) await tracker.begin();
    const settled = new SettledStart();
    const abort = new AbortController();
    this.abort = abort;
    type MotionEvent = Parameters<Parameters<typeof startMotionSource>[1]>[0];
    const handle = (event: MotionEvent) => {
      if (event.type === 'attitude') this.lastYaw = event.yawRad;
      const north = how.northOffset;
      const s = settled.consume(
        event,
        facing === 'compass' && north !== undefined
          ? (yaw) => wrap(north + yaw)
          : headingRad,
      );
      if (s.alignment) engine.consume(s.alignment);
      const next = engine.consume(event);
      if (next.stopped) {
        this.set({ phase: 'stopped', message: next.message });
        this.stopSensors();
        return;
      }
      if (next.pose && next.steps !== this.lastStepCount) {
        this.lastStepCount = next.steps;
        tracker.walk(next.pose.position.x, next.pose.position.y);
      }
      const phase: LivePhase = s.remaining > 0 ? 'settling' : 'tracking';
      if (
        phase !== this.state.phase ||
        s.remaining !== this.state.settling ||
        next.steps !== this.state.steps
      )
        this.set({
          phase,
          settling: s.remaining,
          steps: next.steps,
          message:
            phase === 'settling'
              ? facing === 'chosen'
                ? 'Hold the phone in front of you, facing the way you marked.'
                : facing === 'route'
                  ? 'Hold the phone in front of you and face along the blue line.'
                  : 'Hold the phone in front of you for a moment.'
              : (next.warning ?? ''),
        });
    };
    try {
      const cleanup = await startMotionSource(
        sessionId,
        (event) => {
          if (token !== this.generation) return;
          const began = performance.now();
          try {
            handle(event);
          } finally {
            this.work.add(performance.now() - began);
          }
        },
        (message) => {
          if (token !== this.generation) return;
          this.set({ phase: 'stopped', message });
          this.stopSensors();
        },
        async () => {
          await waitForForeground(AppState, abort.signal);
        },
      );
      if (token !== this.generation) cleanup();
      else this.stopMotion = cleanup;
    } catch (e) {
      if (token === this.generation) {
        this.set({
          phase: 'stopped',
          message: e instanceof Error ? e.message : String(e),
        });
        this.stopSensors();
      }
      throw e;
    }
  }

  /**
   * How long the phone took to handle each motion event lately (the step detector, the
   * positioning filter and everything listening to it), so a slow phone can be compared with a
   * fast one. Null before any event.
   */
  workTiming(): TimingSummary | null {
    return this.work.summary();
  }

  /**
   * Where the phone points in the venue frame (walking-sensor heading corrected by the filter),
   * updated at sensor rate; the heading is null while it is still unknown.
   */
  heading(): LiveHeading | null {
    const pose = this.engine?.snapshot().pose;
    const e = this.tracker?.estimate();
    if (!pose || pose.headingRad === null || !e) return null;
    const venue = wrap(pose.headingRad + e.headingBiasRad);
    const known =
      e.headingBiasSpread < 0.6 ||
      (this.facing !== 'unknown' && this.state.steps < 3);
    return {
      headingRad: known ? venue : null,
      spreadRad: e.headingBiasSpread,
      northOffset: this.lastYaw === null ? null : wrap(venue - this.lastYaw),
      walkedMetres: this.state.steps * this.stepLength,
      facing: this.facing ?? 'route',
      settled: this.state.phase === 'tracking',
      ambiguity: e.alternativeWeight,
      magneticDisturbance: this.magnetic?.disturbance ?? 0,
    };
  }

  /**
   * What this walk taught about the phone and walker (ADR-0015), only once the filter is sure:
   * the stride (step length times the learned scale) and the RSSI offset against the beacons'
   * calibration. Null while not confident.
   */
  learned(): { stepLengthMetres?: number; rssiOffsetDb?: number } | null {
    const e = this.tracker?.assist.fusion.estimate();
    if (!e || e.sigmaMetres > 2.5 || this.state.steps < 30) return null;
    const offset = this.tracker?.assist.fusion.lastOffset;
    return {
      ...(e.headingBiasSpread < 0.3
        ? { stepLengthMetres: this.stepLength * e.stepScale }
        : {}),
      ...(offset && offset.readings >= 3 ? { rssiOffsetDb: offset.db } : {}),
    };
  }

  /** Rooms the walker is probably in, most likely first (empty before the filter has a position). */
  roomBelief(): RoomBelief[] {
    const fusion = this.tracker?.assist.fusion;
    if (!fusion || !this.tracker?.positioned) return [];
    return roomBelief(
      this.options.venue,
      this.options.floorId,
      fusion.weightedPoints(),
    );
  }
  /** Median RSSI per beacon the filter is using now. */
  readings(): { tag: string; rssi: number }[] {
    return this.tracker?.readings() ?? [];
  }

  /** The strongest beacon heard on each floor just now (floor evidence). */
  floorVotes(): { floorId: string; rssi: number }[] {
    return this.tracker?.floorVotes() ?? [];
  }

  /** Beacons in the layout and when this phone last heard them (empty without a beacon stream). */
  beaconHealth(): BeaconHealth[] {
    return this.tracker?.health() ?? [];
  }

  /**
   * Floor sensing for this walk's log (Plan 006): the floor detector's settings, each barometer
   * sample it received (`t` = `performance.now() / 1000`, as `watchPressure` reports) and each floor
   * decision. Ignored while live position is not running.
   */
  recordFloorConfig(config: FloorChangeConfig) {
    // Kept for the logs of later starts (after the background, a new beacon layout).
    this.floorConfig = { ...config };
    this.tracker?.recordFloorConfig(config);
  }
  recordPressure(sample: {
    t: number;
    pressureHPa: number;
    stepping?: boolean;
  }) {
    this.tracker?.recordPressure(sample);
  }
  recordFloorEvent(event: Omit<FloorLogEvent, 't'> & { t?: number }) {
    this.tracker?.recordFloorEvent(event);
  }

  /** A trusted correction: the user scanned a marker or confirmed where they are. */
  correct(p: P, sigma = 1.2) {
    this.tracker?.relocate(p.x, p.y, sigma);
  }
  /** The route now being followed on this floor (after a re-route or a new leg); null clears it. */
  setRoute(route: P[] | null) {
    this.route = route && route.length > 1 ? route : null;
    this.tracker?.setRoute(this.route);
  }

  private stopSensors() {
    this.abort?.abort();
    this.abort = null;
    this.stopMotion?.();
    this.stopMotion = null;
    this.stopMagnetic?.();
    this.stopMagnetic = null;
    this.tracker?.finish();
    this.tracker = null;
    this.engine = null;
  }
  stop() {
    this.generation++;
    this.stopSensors();
    this.lastStepCount = 0;
    if (this.state.phase !== 'idle')
      this.set({
        phase: 'idle',
        settling: 0,
        fix: null,
        steps: 0,
        message: '',
      });
  }
}
