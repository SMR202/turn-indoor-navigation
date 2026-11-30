import {
  AssistFusion,
  BLE_PROXIMITY_REVISION,
  DEFAULT_PROXIMITY_CONFIG,
  bleTraceRecordSchema,
  floorLogEventSchema,
  type AssistConfig,
  type AssistEstimate,
  type BeaconPlacementSet,
  type BleTraceRecord,
  type FloorChangeConfig,
  type FloorLogEvent,
  type FusionMap,
} from '@turn/positioning-core';
import { startBeaconStream, type StreamSample } from './ble';

/** The layout tag a sample belongs to: its frame identity, or an address/name alternative. */
export function matchTag(s: StreamSample, tags: Set<string>) {
  if (tags.has(s.tag)) return s.tag;
  return s.alt?.find((a) => tags.has(a)) ?? null;
}

const TICK_MS = 1000;
const MAX_SAMPLES = 60000;
const MAX_PRESSURE = 20000;
const MAX_FLOOR_EVENTS = 2000;

export type BeaconHealth = {
  tag: string;
  /** Seconds since the last packet, null if never heard this session. */
  silentSeconds: number | null;
  rssi: number | null;
};
export type TrackerEstimate = AssistEstimate;

type Clock = () => number;
export type TrackerOptions = {
  floorId: string;
  map: FusionMap;
  placements: BeaconPlacementSet | null;
  platform: 'ios' | 'android';
  navigationSessionId?: string;
  start?: typeof startBeaconStream;
  now?: Clock;
  /** Evidence-policy overrides (for example a longer radio window for iBeacon ranging). */
  assist?: Partial<AssistConfig>;
  /** Where finished traces go (the test app saves them for upload); none by default. */
  save?: (trace: BleTraceRecord) => void;
  /**
   * The venue, for a log of a walk without a beacon layout (recorded with an empty layout). Without
   * it, and without placements, nothing is saved.
   */
  venue?: { venueId: string; venueRevision: string };
  seed?: number;
  /**
   * Beacons on the venue's other floors: heard only to tell which floor the phone is on (a slab
   * weakens them by 15–20 dB), never used for position.
   */
  otherFloors?: { tag: string; floorId: string }[];
};

/**
 * Live positioning controller (ADR-0009, ADR-0010): runs the beacon stream and the recorder around
 * the shared AssistFusion policy, so live behaviour and offline replay are the same code.
 * Outside React; the screen only subscribes to its estimates.
 */
export class AssistedTracker {
  readonly assist: AssistFusion;
  private readonly samples: StreamSample[] = [];
  private readonly pdrLog: NonNullable<BleTraceRecord['pdr']> = [];
  private readonly fusedLog: NonNullable<BleTraceRecord['fused']> = [];
  private readonly pressureLog: NonNullable<BleTraceRecord['pressure']> = [];
  private readonly floorLog: FloorLogEvent[] = [];
  private floorConfig: FloorChangeConfig | null = null;
  private readonly events: BleTraceRecord['events'] = [];
  private readonly landmarks: NonNullable<BleTraceRecord['landmarks']> = [];
  private listeners = new Set<(e: TrackerEstimate | null) => void>();
  private stopStream: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Seconds on the `now` clock at which this walk's times start (set on first use). */
  private origin: number | null = null;
  private startedIso = '';
  private dropped = 0;
  private failure: string | null = null;
  private finished = false;
  private started = false;
  private lastFusedLog = -Infinity;
  private readonly floorSamples: {
    t: number;
    floorId: string;
    rssi: number;
  }[] = [];

  constructor(private readonly options: TrackerOptions) {
    this.assist = new AssistFusion(
      options.map,
      options.placements?.beacons ?? [],
      options.assist ?? {},
      options.seed ?? 1,
    );
  }

  get beaconCount() {
    return this.assist.beaconCount;
  }
  get positioned() {
    return this.assist.hasPosition;
  }
  get streamFailure() {
    return this.failure;
  }
  private nowSeconds() {
    return (this.options.now ?? (() => performance.now()))() / 1000;
  }
  /** The walk's time origin: fixed the first time anything is recorded, so all logs share it. */
  private originSeconds() {
    if (this.origin === null) {
      this.origin = this.nowSeconds();
      this.startedIso = new Date().toISOString();
    }
    return this.origin;
  }
  private clock() {
    return this.nowSeconds() - this.originSeconds();
  }

  /** Starts the beacon stream. Safe to call without placements: walking + map fusion still works. */
  async begin() {
    if (this.started) return;
    this.started = true;
    this.originSeconds();
    const elsewhere = new Map(
      (this.options.otherFloors ?? []).map((b) => [b.tag, b.floorId]),
    );
    if (this.assist.beaconCount === 0 && elsewhere.size === 0) return;
    const start = this.options.start ?? startBeaconStream;
    const tags = new Set(
      (this.options.placements?.beacons ?? []).map((b) => b.tag),
    );
    const otherTags = new Set(elsewhere.keys());
    this.stopStream = await start(
      (batch, drop) => {
        this.dropped += drop;
        const at = this.clock();
        for (const s of batch) {
          // A beacon may be laid out by its address or name instead of its frame identity.
          const tag = matchTag(s, tags);
          if (!tag) {
            // A beacon on another floor: remembered for a few seconds as a floor hint.
            const other = matchTag(s, otherTags);
            if (other) {
              this.floorSamples.push({
                t: at,
                floorId: elsewhere.get(other)!,
                rssi: s.rssi,
              });
              while (
                this.floorSamples.length > 400 ||
                (this.floorSamples[0] && this.floorSamples[0].t < at - 8)
              )
                this.floorSamples.shift();
            }
            continue;
          }
          if (this.samples.length < MAX_SAMPLES)
            this.samples.push({ t: s.t, tag, rssi: s.rssi });
          else this.dropped++;
          this.assist.addSample(at, tag, s.rssi);
        }
      },
      (message) => {
        this.failure = message;
      },
      // Beacons known only by their advertised name need discovery frames.
      {
        discover: [...tags, ...otherTags].some((t) => t.startsWith('NM')),
      },
    );
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  subscribe(listener: (e: TrackerEstimate | null) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private publish() {
    const e = this.assist.estimate();
    if (!e) return;
    const t = this.clock();
    if (t - this.lastFusedLog >= 1 && this.fusedLog.length < 20000) {
      this.lastFusedLog = t;
      this.fusedLog.push({
        t,
        x: e.x,
        y: e.y,
        sigma: e.displaySigmaMetres,
        floorId: this.options.floorId,
      });
    }
    for (const l of this.listeners) l(e);
  }
  estimate() {
    return this.assist.estimate();
  }

  private tick() {
    if (this.finished) return;
    const { proximity } = this.assist.tick(this.clock());
    if (proximity) {
      this.events.push({
        t: proximity.t,
        tag: proximity.tag,
        anchorId: proximity.anchorId,
        smoothedRssi: proximity.smoothedRssi,
        referenceRssi: proximity.referenceRssi,
        marginDb: proximity.marginDb,
        runnerUp: proximity.runnerUp,
        samplesInWindow: proximity.samplesInWindow,
        estimate: {
          floorId: this.options.floorId,
          x: proximity.before.x,
          y: proximity.before.y,
        },
        beacon: proximity.beacon,
        discrepancyMetres: Math.hypot(
          proximity.before.x - proximity.beacon.x,
          proximity.before.y - proximity.beacon.y,
        ),
      });
    }
    this.publish();
  }

  /**
   * Finds a starting position from beacon readings alone. Waits for the signal window to fill
   * (default 6 s) and returns null when too few beacons were heard.
   */
  async locate(waitMs = 6000): Promise<TrackerEstimate | null> {
    await new Promise((r) => setTimeout(r, waitMs));
    if (!this.assist.locate(this.clock())) return null;
    this.publish();
    return this.assist.estimate();
  }

  /**
   * A trusted position: user tap, QR, confirmed fingerprint, known anchor. `headingSigma` (rad)
   * is how unsure the starting walking direction is.
   */
  setPosition(
    x: number,
    y: number,
    sigma = 1,
    headingSigma?: number,
    flipShare = 0,
  ) {
    this.assist.setPosition(x, y, sigma, headingSigma, flipShare);
    this.publish();
  }
  /** A correction while walking (tap on the map): keeps the learned heading and stride. */
  relocate(x: number, y: number, sigma = 1.2) {
    this.assist.relocate(x, y, sigma);
    this.publish();
  }
  /** The route being followed (null when not navigating): a soft prior, never a constraint. */
  setRoute(route: { x: number; y: number }[] | null) {
    this.assist.setRoute(route);
  }
  /** A measured position (fingerprint candidate): blends with the current belief. */
  fixPosition(x: number, y: number, sigma: number) {
    this.assist.fixPosition(x, y, sigma);
    this.publish();
  }

  /** Sets the walking-sensor reference point; later displacements are deltas from it. */
  syncRaw(x: number, y: number) {
    this.assist.syncRaw(x, y);
  }
  /** Feed the raw PDR position each time it changes. */
  walk(x: number, y: number) {
    if (this.pdrLog.length < 20000)
      this.pdrLog.push({
        t: this.clock(),
        x,
        y,
        floorId: this.options.floorId,
      });
    if (this.assist.walk(x, y)) this.publish();
  }
  /** User-confirmed ground truth: "I am at this map point now". Evaluation only; never moves the dot. */
  markLandmark(id: string, x: number, y: number) {
    const e = this.assist.estimate();
    this.landmarks.push({
      t: this.clock(),
      id,
      x,
      y,
      floorId: this.options.floorId,
      ...(e ? { estimate: { x: e.x, y: e.y } } : {}),
    });
  }

  /** The floor detector's settings for this walk, so a replay starts from the same ones. */
  recordFloorConfig(config: FloorChangeConfig) {
    this.floorConfig = { ...config };
  }
  /**
   * A barometer sample exactly as the floor detector received it. `t` is seconds on this tracker's
   * clock source (`performance.now() / 1000` by default, which is what `watchPressure` reports).
   * Samples that do not move time forward are skipped: the detector ignores them too.
   */
  recordPressure(sample: {
    t: number;
    pressureHPa: number;
    stepping?: boolean;
  }) {
    if (this.finished || this.pressureLog.length >= MAX_PRESSURE) return;
    const t = sample.t - this.originSeconds();
    const last = this.pressureLog.at(-1);
    if (
      !Number.isFinite(t) ||
      t < 0 ||
      (last && t <= last.t) ||
      !(sample.pressureHPa >= 300 && sample.pressureHPa <= 1200)
    )
      return;
    this.pressureLog.push({
      t,
      pressureHPa: sample.pressureHPa,
      ...(sample.stepping !== undefined ? { stepping: sample.stepping } : {}),
    });
  }
  /**
   * A floor decision (barometer change, beacon vote, route hint, the walker's choice). `t` as for
   * `recordPressure` (a barometer event's own time), or now when absent. Invalid events are dropped
   * rather than costing the whole log.
   */
  recordFloorEvent(event: Omit<FloorLogEvent, 't'> & { t?: number }) {
    if (this.finished || this.floorLog.length >= MAX_FLOOR_EVENTS) return;
    const t =
      event.t === undefined ? this.clock() : event.t - this.originSeconds();
    const parsed = floorLogEventSchema.safeParse({
      ...event,
      t: Math.max(0, t),
    });
    if (parsed.success) this.floorLog.push(parsed.data);
  }

  /** The radio readings the filter would use now (median RSSI per beacon). */
  readings() {
    return this.assist.readings(this.clock());
  }
  health(): BeaconHealth[] {
    return this.assist.health(this.clock());
  }
  /**
   * The strongest beacon heard on each floor in the last few seconds (this floor from the filter's
   * own readings): evidence for which floor the phone is on.
   */
  floorVotes(windowSeconds = 4): { floorId: string; rssi: number }[] {
    const best = new Map<string, number>();
    const here = this.readings();
    if (here.length)
      best.set(this.options.floorId, Math.max(...here.map((r) => r.rssi)));
    const since = this.clock() - windowSeconds;
    for (const s of this.floorSamples)
      if (s.t >= since)
        best.set(s.floorId, Math.max(best.get(s.floorId) ?? -Infinity, s.rssi));
    return [...best].map(([floorId, rssi]) => ({ floorId, rssi }));
  }

  /** Stops the stream and saves the assisted-navigation trace (null when nothing was recorded). */
  finish(): BleTraceRecord | null {
    if (this.finished) return null;
    this.finished = true;
    if (this.timer) clearInterval(this.timer);
    this.stopStream?.();
    const venue = this.options.venue;
    const placements: BeaconPlacementSet | null =
      this.options.placements ??
      (venue
        ? {
            schemaVersion: 1,
            venueId: venue.venueId,
            venueRevision: venue.venueRevision,
            deviceProfile: 'venue-layout',
            beacons: [],
          }
        : null);
    if (
      !placements ||
      this.fusedLog.length + this.samples.length + this.pressureLog.length === 0
    )
      return null;
    // Barometer events carry their sample's time, which can be a moment before a beacon vote
    // logged on arrival: order them (stable) for the record.
    const floorEvents = [...this.floorLog].sort((a, b) => a.t - b.t);
    const parsed = bleTraceRecordSchema.safeParse({
      kind: 'ble-trace',
      schemaVersion: 1,
      sessionId: `ble-trace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      detectorRevision: BLE_PROXIMITY_REVISION,
      mode: 'assist',
      ...(this.options.navigationSessionId
        ? { navigationSessionId: this.options.navigationSessionId }
        : {}),
      startedAt: this.startedIso || new Date().toISOString(),
      platform: this.options.platform,
      placements,
      config: DEFAULT_PROXIMITY_CONFIG,
      samples: this.samples,
      events: this.events,
      droppedSamples: this.dropped,
      floorId: this.options.floorId,
      pdr: this.pdrLog,
      fused: this.fusedLog,
      ...(this.landmarks.length ? { landmarks: this.landmarks } : {}),
      ...(this.pressureLog.length ? { pressure: this.pressureLog } : {}),
      ...(this.floorConfig ? { floorConfig: this.floorConfig } : {}),
      ...(floorEvents.length ? { floorEvents } : {}),
    });
    if (!parsed.success) return null;
    this.options.save?.(parsed.data);
    return parsed.data;
  }
}
