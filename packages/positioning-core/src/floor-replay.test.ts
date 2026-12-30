import { describe, expect, it } from 'vitest';
import { bleTraceRecordSchema, type BleTraceRecord } from './ble-proximity';
import { FloorChangeDetector, type FloorChangeConfig } from './floor';
import {
  compareFloorChanges,
  replayFloorChanges,
  traceFloorId,
  traceFloorMap,
} from './floor-replay';

/** Pressure (hPa) at a height (m): the inverse of `pressureAltitude`. */
const pressureAt = (metres: number, seaLevel = 1013.25) =>
  seaLevel * Math.pow(1 - metres / 44330, 1 / 0.190263);

/** Deterministic noise in [-1, 1]. */
function noise(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/**
 * A synthetic walk recorded the way the visitor app does (Plan 006): pressure twice a second, fed
 * to the detector and logged as it was fed, with each change logged as a barometer decision.
 * Simulated only: it shows the replay path equals the live path, not how a building behaves.
 */
function recordWalk(
  segments: { seconds: number; climb?: number; stepping?: boolean }[],
  config: Partial<FloorChangeConfig> = {},
) {
  const rnd = noise(11);
  const detector = new FloorChangeDetector(config);
  const pressure: NonNullable<BleTraceRecord['pressure']> = [];
  const floorEvents: NonNullable<BleTraceRecord['floorEvents']> = [];
  const live = [];
  let t = 0;
  let h = 540;
  for (const seg of segments)
    for (let i = 0; i < seg.seconds * 2; i++) {
      t += 0.5;
      h += (seg.climb ?? 0) * 0.5;
      const sample = {
        t,
        pressureHPa: pressureAt(h) + rnd() * 0.02,
        stepping: seg.stepping ?? false,
      };
      pressure.push(sample);
      const e = detector.update(sample);
      if (!e) continue;
      live.push(e);
      floorEvents.push({
        t: e.t,
        kind: 'barometer',
        floorId: e.floors > 0 ? 'upper' : 'lower',
        floors: e.floors,
        deltaMetres: e.deltaMetres,
        durationSeconds: e.durationSeconds,
        via: e.via,
        confidence: e.confidence,
        switched: true,
      });
    }
  const trace: BleTraceRecord = {
    kind: 'ble-trace',
    schemaVersion: 1,
    sessionId: 'ble-trace-1700000000000-floor',
    detectorRevision: 'ble-proximity-v1',
    mode: 'assist',
    startedAt: '2026-12-01T09:00:00.000Z',
    platform: 'android',
    placements: {
      schemaVersion: 1,
      venueId: 'demo',
      venueRevision: '1',
      deviceProfile: 'venue-layout',
      beacons: [],
    },
    config: {
      windowSeconds: 2,
      minSamples: 3,
      nearDeltaDb: 8,
      marginDb: 6,
      holdSeconds: 1,
      releaseDeltaDb: 14,
    },
    samples: [],
    events: [],
    droppedSamples: 0,
    floorId: 'lower',
    pressure,
    floorConfig: detector.config,
    floorEvents,
  };
  return { trace, live };
}

// Stand, climb one storey of stairs in 14 s, walk on, come back down, walk on.
const upAndDown = [
  { seconds: 20 },
  { seconds: 14, climb: 3.6 / 14, stepping: true },
  { seconds: 30, stepping: true },
  { seconds: 14, climb: -3.6 / 14, stepping: true },
  { seconds: 30, stepping: true },
];

describe('floor replay from walk logs (synthetic)', () => {
  it('reproduces the recorded detector events exactly, also after a JSON round trip', () => {
    const { trace, live } = recordWalk(upAndDown);
    expect(live.map((e) => e.floors)).toEqual([1, -1]);
    expect(bleTraceRecordSchema.safeParse(trace).success).toBe(true);
    const stored = bleTraceRecordSchema.parse(
      JSON.parse(JSON.stringify(trace)),
    );
    const replayed = replayFloorChanges(stored);
    expect(replayed).toEqual(live);
    const cmp = compareFloorChanges(replayed, stored.floorEvents);
    expect(cmp.matched).toHaveLength(2);
    expect(cmp.extra).toEqual([]);
    expect(cmp.missing).toEqual([]);
    expect(cmp.matched.every((m) => m.recorded.t === m.replayed.t)).toBe(true);
  });

  it('replays with other settings for a sweep, and reports the differences', () => {
    const { trace } = recordWalk(upAndDown);
    // A storey of 1.8 m makes the same climb two floors: none match the phone's single floors.
    const half = compareFloorChanges(
      replayFloorChanges(trace, { floorHeight: 1.8 }),
      trace.floorEvents,
    );
    expect(half.extra.map((e) => e.floors)).toEqual([2, -2]);
    expect(half.missing).toHaveLength(2);
    // A threshold above one storey finds nothing.
    const strict = replayFloorChanges(trace, { threshold: 1.2 });
    expect(strict).toEqual([]);
    expect(compareFloorChanges(strict, trace.floorEvents).missing).toHaveLength(
      2,
    );
  });

  it("starts from the log's own detector settings, not the defaults", () => {
    // Recorded in a venue with 7.2 m storeys: one floor there is two default storeys.
    const { trace, live } = recordWalk(
      [
        { seconds: 20 },
        { seconds: 24, climb: 7.2 / 24, stepping: true },
        { seconds: 30, stepping: true },
      ],
      { floorHeight: 7.2 },
    );
    expect(live.map((e) => e.floors)).toEqual([1]);
    expect(replayFloorChanges(trace).map((e) => e.floors)).toEqual([1]);
    const unknown = { ...trace, floorConfig: undefined };
    expect(replayFloorChanges(unknown).map((e) => e.floors)).toEqual([2]);
  });

  it('only compares barometer decisions, and pairs within the time tolerance', () => {
    const { trace, live } = recordWalk(upAndDown);
    const shifted = trace.floorEvents!.map((e) => ({ ...e, t: e.t + 0.8 }));
    const withOthers = [
      { t: 1, kind: 'route' as const, floorId: 'upper' },
      ...shifted,
      { t: 200, kind: 'confirmed' as const, floorId: 'lower' },
    ];
    expect(compareFloorChanges(live, withOthers).matched).toHaveLength(2);
    expect(compareFloorChanges(live, withOthers, 0.5).matched).toHaveLength(0);
  });
});

describe('which floor a walk log belongs to', () => {
  const base = recordWalk([{ seconds: 5 }]).trace;
  const venue = {
    venueId: 'demo',
    floors: [
      { id: 'lower', walls: [], walkablePolygons: [] },
      { id: 'upper', walls: [], walkablePolygons: [] },
    ],
  };
  it('uses the logged floor, else the fused positions, else the beacon layout', () => {
    expect(traceFloorId(base)).toBe('lower');
    const old = { ...base, floorId: undefined };
    expect(traceFloorId(old)).toBeNull();
    expect(
      traceFloorId({
        ...old,
        fused: [{ t: 1, x: 0, y: 0, sigma: 1, floorId: 'upper' }],
      }),
    ).toBe('upper');
    expect(
      traceFloorId({
        ...old,
        placements: {
          ...old.placements,
          beacons: [{ tag: 'B1', floorId: 'upper', x: 0, y: 0 }],
        },
      }),
    ).toBe('upper');
  });
  it("replays on that floor's map, and refuses another venue or an unknown floor", () => {
    expect(
      traceFloorMap(venue, { ...base, floorId: 'upper' }).map?.floorId,
    ).toBe('upper');
    expect(traceFloorMap(venue, { ...base, floorId: 'roof' }).reason).toMatch(
      /roof/,
    );
    expect(
      traceFloorMap(venue, {
        ...base,
        placements: { ...base.placements, venueId: 'elsewhere' },
      }).map,
    ).toBeNull();
    const old = { ...base, floorId: undefined };
    expect(traceFloorMap(venue, old).reason).toBe('floor unknown');
    // A one-floor venue needs no floor id (logs from before floors were logged).
    expect(
      traceFloorMap({ ...venue, floors: [venue.floors[0]!] }, old).map?.floorId,
    ).toBe('lower');
  });
});
