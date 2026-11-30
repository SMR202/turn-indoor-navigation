import { useEffect, useRef, useState } from 'react';
import {
  FloorBelief,
  FloorChangeDetector,
  shownFloor,
  type FloorChangeEvent,
} from '@turn/positioning-core';
import { barometerAvailable, watchPressure } from '@turn/positioning-runtime';
import { walkLog, walkLogsEnabled } from './walk-logs';

export type FloorChange = {
  floorId: string;
  /** What decided it. */
  source: 'barometer' | 'beacons';
  event?: FloorChangeEvent;
};

/**
 * Which floor the walker is on while the live dot runs (Plan 005 §6.2): the barometer reports
 * floor changes, beacons vote for their floor, and the route adds a nudge at stairs and lifts.
 * `onChange` fires when another floor has become clearly more likely than the one shown.
 *
 * Feature-detected: without a barometer the beacons and the walker's confirmation carry it.
 *
 * In test builds every barometer sample the detector receives, and every floor decision, goes into
 * the walk log (Plan 006) so the thresholds can be tuned by replaying real walks. A one-floor venue
 * logs pressure only (nothing to decide there, but its walks still test for false changes).
 */
export function useFloorSensing(input: {
  floors: { id: string; level: number }[];
  /** The floor the live dot is on; null while it is not running. */
  liveFloorId: string | null;
  /** Storey height in metres for this venue. */
  floorHeight?: number;
  /** Whether steps were detected in the last couple of seconds. */
  stepping: () => boolean;
  /** The strongest beacon heard on each floor just now. */
  votes: () => { floorId: string; rssi: number }[];
  /** The floor the route goes to next, while the walker is at its stairs or lift. */
  expectedFloorId: string | null;
  onChange: (change: FloorChange) => void;
}) {
  const [barometer, setBarometer] = useState<boolean | null>(null);
  /** A floor that leads without being clear enough to switch: the app may ask. */
  const [doubt, setDoubt] = useState<string | null>(null);
  const latest = useRef(input);
  latest.current = input;
  const belief = useRef<FloorBelief | null>(null);
  /** The floor this detector run started on (walk-log entries belong to its log only). */
  const runFloor = useRef<string | null>(null);
  /** The floor the belief led with at the last logged decision. */
  const leader = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    void barometerAvailable().then((ok) => alive && setBarometer(ok));
    return () => {
      alive = false;
    };
  }, []);

  const floorsKey = input.floors.map((f) => `${f.id}:${f.level}`).join('|');
  const multi = input.floors.length > 1;
  useEffect(() => {
    const start = latest.current.liveFloorId;
    belief.current = null;
    runFloor.current = start;
    leader.current = start;
    setDoubt(null);
    if (!start) return;
    const detector = new FloorChangeDetector(
      latest.current.floorHeight
        ? { floorHeight: latest.current.floorHeight }
        : {},
    );
    walkLog.floorConfig(start, detector.config);
    /** The barometer sample exactly as the detector gets it, logged first. */
    const sampled = (s: { t: number; pressureHPa: number }) => {
      const sample = { ...s, stepping: latest.current.stepping() };
      walkLog.pressure(start, sample);
      return sample;
    };
    if (!multi) {
      // Pressure is read here only to log it, so only in test builds.
      if (!barometer || !walkLogsEnabled) return;
      return watchPressure((s) => void sampled(s));
    }
    // The live dot was just started on this floor (by a fix, a code or a confirmation).
    const b = new FloorBelief(latest.current.floors, start, 0.92);
    belief.current = b;
    let lastSource: FloorChange['source'] = 'beacons';
    let lastEvent: FloorChangeEvent | undefined;
    let lastExpected: string | null = null;
    const decide = (log?: {
      kind: 'barometer' | 'beacons' | 'route';
      event?: FloorChangeEvent;
    }) => {
      const now = latest.current.liveFloorId;
      if (!now) return;
      const estimate = b.estimate();
      const shown = shownFloor(now, estimate);
      setDoubt(shown.ask ? estimate.floorId : null);
      const switched = shown.floorId !== now;
      // Logged: every barometer change, and beacon or route evidence that moved the lead or the map.
      if (
        log &&
        (log.event || switched || estimate.floorId !== leader.current)
      ) {
        const e = log.event;
        walkLog.floorEvent(start, {
          kind: log.kind,
          floorId: estimate.floorId,
          probability: estimate.probability,
          ...(e
            ? {
                t: e.t,
                floors: e.floors,
                deltaMetres: e.deltaMetres,
                durationSeconds: e.durationSeconds,
                via: e.via,
                confidence: e.confidence,
              }
            : {}),
          ...(switched ? { switched: true } : {}),
        });
      }
      leader.current = estimate.floorId;
      if (switched)
        latest.current.onChange({
          floorId: shown.floorId,
          source: lastSource,
          event: lastEvent,
        });
    };
    const stopPressure = barometer
      ? watchPressure((s) => {
          const e = detector.update(sampled(s));
          if (!e) return;
          lastSource = 'barometer';
          lastEvent = e;
          b.moved(e.floors, 0.9 * e.confidence);
          decide({ kind: 'barometer', event: e });
        })
      : () => undefined;
    const timer = setInterval(() => {
      const votes = latest.current.votes();
      if (votes.length) {
        lastSource = 'beacons';
        lastEvent = undefined;
        b.heard(votes);
      }
      const expected = latest.current.expectedFloorId;
      if (expected) b.expected(expected, 0.12);
      if (expected !== lastExpected) {
        lastExpected = expected;
        if (expected)
          walkLog.floorEvent(start, {
            kind: 'route',
            floorId: expected,
            probability:
              b.estimate().all.find((f) => f.floorId === expected)
                ?.probability ?? 0,
          });
      }
      decide(
        votes.length
          ? { kind: 'beacons' }
          : expected
            ? { kind: 'route' }
            : undefined,
      );
    }, 1000);
    return () => {
      stopPressure();
      clearInterval(timer);
    };
    // A new live floor restarts the belief there.
  }, [input.liveFloorId, multi, floorsKey, barometer]);

  return {
    /** Whether this phone has a pressure sensor (null while unknown). */
    barometer,
    doubt,
    /** The walker said which floor they are on. */
    confirm: (floorId: string) => {
      const b = belief.current;
      if (!b) return;
      b.confirmed(floorId);
      leader.current = b.estimate().floorId;
      if (runFloor.current)
        walkLog.floorEvent(runFloor.current, {
          kind: 'confirmed',
          floorId,
          probability:
            b.estimate().all.find((f) => f.floorId === floorId)?.probability ??
            0,
        });
    },
  };
}
