import type { VenuePackage } from '@turn/venue-model';
import type { BleTraceRecord, FloorLogEvent } from './ble-proximity';
import {
  FloorChangeDetector,
  type FloorChangeConfig,
  type FloorChangeEvent,
} from './floor';
import type { FusionMap } from './fusion';

/**
 * Replays a walk log's barometer input through `FloorChangeDetector` (ADR-0017 revisit, Plan 006):
 * the log's own detector settings, with `overrides` on top for a parameter sweep. With no
 * overrides it reproduces what the phone's detector decided, as long as the detector code is the
 * same and the log began when the phone's detector did (a floor change or a fresh start).
 */
export function replayFloorChanges(
  trace: Pick<BleTraceRecord, 'pressure' | 'floorConfig'>,
  overrides: Partial<FloorChangeConfig> = {},
): FloorChangeEvent[] {
  const detector = new FloorChangeDetector({
    ...(trace.floorConfig ?? {}),
    ...overrides,
  });
  const events: FloorChangeEvent[] = [];
  for (const s of trace.pressure ?? []) {
    const e = detector.update(s);
    if (e) events.push(e);
  }
  return events;
}

/**
 * The floor a walk log was recorded on: its own `floorId`, else the one floor its fused positions
 * or beacon layout name. Null when the log cannot tell (older multi-floor layouts).
 */
export function traceFloorId(
  trace: Pick<BleTraceRecord, 'floorId' | 'fused' | 'placements'>,
): string | null {
  if (trace.floorId) return trace.floorId;
  const only = (ids: (string | undefined)[]) => {
    const set = new Set(ids.filter((x): x is string => Boolean(x)));
    return set.size === 1 ? [...set][0]! : null;
  };
  return (
    only((trace.fused ?? []).map((f) => f.floorId)) ??
    only(trace.placements.beacons.map((b) => b.floorId))
  );
}

/**
 * The walls and walkable space of the floor a walk log was recorded on, for replaying it through
 * the fusion. Refuses (with the reason) a log from another venue, or one whose floor this venue
 * does not have, instead of replaying it on the wrong map. A one-floor venue needs no floor id.
 */
export function traceFloorMap(
  venue: {
    venueId: string;
    floors: Pick<
      VenuePackage['floors'][number],
      'id' | 'walls' | 'walkablePolygons'
    >[];
  },
  trace: Pick<BleTraceRecord, 'floorId' | 'fused' | 'placements'>,
): { map: FusionMap; reason: null } | { map: null; reason: string } {
  if (trace.placements.venueId !== venue.venueId)
    return {
      map: null,
      reason: `recorded in venue ${trace.placements.venueId}, not ${venue.venueId}`,
    };
  const id = traceFloorId(trace);
  const floor =
    venue.floors.find((f) => f.id === id) ??
    (id === null && venue.floors.length === 1 ? venue.floors[0] : undefined);
  if (!floor)
    return {
      map: null,
      reason: id ? `floor ${id} is not in this venue` : 'floor unknown',
    };
  return {
    map: {
      floorId: floor.id,
      walls: floor.walls,
      walkable: floor.walkablePolygons,
    },
    reason: null,
  };
}

export type FloorEventComparison = {
  /** Replayed and recorded barometer changes that agree on storeys within the time tolerance. */
  matched: { replayed: FloorChangeEvent; recorded: FloorLogEvent }[];
  /** Replayed changes the phone did not record. */
  extra: FloorChangeEvent[];
  /** Recorded changes the replay did not find. */
  missing: FloorLogEvent[];
};

/** Pairs replayed changes with the log's recorded barometer events, in time order. */
export function compareFloorChanges(
  replayed: FloorChangeEvent[],
  recorded: FloorLogEvent[] | undefined,
  toleranceSeconds = 1,
): FloorEventComparison {
  const pool = (recorded ?? []).filter((e) => e.kind === 'barometer');
  const used = new Set<number>();
  const matched: FloorEventComparison['matched'] = [];
  const extra: FloorChangeEvent[] = [];
  for (const r of replayed) {
    let best = -1;
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i]!;
      if (used.has(i) || p.floors !== r.floors) continue;
      if (Math.abs(p.t - r.t) > toleranceSeconds) continue;
      if (best < 0 || Math.abs(p.t - r.t) < Math.abs(pool[best]!.t - r.t))
        best = i;
    }
    if (best < 0) extra.push(r);
    else {
      used.add(best);
      matched.push({ replayed: r, recorded: pool[best]! });
    }
  }
  return {
    matched,
    extra,
    missing: pool.filter((_, i) => !used.has(i)),
  };
}
