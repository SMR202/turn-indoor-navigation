import {
  pointAlong,
  projectOnPolyline,
  polylineLength,
  type P,
  type Scene,
} from '@turn/map-scene';
import { calculateRoute } from '@turn/routing';
import type { VenuePackage } from '@turn/venue-model';
import { buildSteps, cleanPolyline, type Step } from './directions';

/** The part of a route on one floor. `offset` is the walked distance where it starts (metres). */
export type Leg = {
  floorId: string;
  points: P[];
  offset: number;
  length: number;
};
export type Journey = {
  legs: Leg[];
  /** Walking length on the floors (metres). */
  length: number;
  /** Routing cost including stairs/lift travel (metres-equivalent), for time estimates. */
  distanceMetres: number;
  steps: Step[];
};

type Connector = VenuePackage['connectors'][number];
const connectorName: Record<Connector['kind'], string> = {
  stairs: 'stairs',
  lift: 'lift',
  escalator: 'escalator',
  ramp: 'ramp',
};

/** Which connector a route used between two nodes on different floors. */
function connectorBetween(
  pkg: VenuePackage,
  a: string,
  b: string,
  stepFree: boolean,
) {
  const edges = pkg.edges.filter(
    (e) =>
      e.connectorId &&
      ((e.from === a && e.to === b) ||
        (e.bidirectional && e.from === b && e.to === a)) &&
      (!stepFree || e.stepFree),
  );
  const best = edges.sort((x, y) => x.distanceMetres - y.distanceMetres)[0];
  return pkg.connectors.find((c) => c.id === best?.connectorId) ?? null;
}

/**
 * A route as legs per floor with turn-by-turn steps; floor changes become "Take the stairs up to
 * Level 1" steps. Returns null when no route exists.
 */
export function planJourney(
  pkg: VenuePackage,
  fromNode: string,
  toNode: string,
  options: { stepFree: boolean },
  scenes: Record<string, Scene>,
  destination: string,
): Journey | null {
  const r = calculateRoute(pkg, fromNode, toNode, {
    stepFree: options.stepFree,
  });
  if (r.status !== 'ok') return null;
  const g = r.route.geometry;
  const ids = r.route.nodeIds;
  const floorOf = new Map(pkg.floors.map((f) => [f.id, f]));
  const legs: Leg[] = [];
  const boundaries: {
    connector: Connector | null;
    to: string;
    from: string;
  }[] = [];
  let start = 0;
  let offset = 0;
  for (let i = 1; i <= g.length; i++) {
    if (i < g.length && g[i]!.floorId === g[start]!.floorId) continue;
    const points = cleanPolyline(
      g.slice(start, i).map(({ x, y }) => ({ x, y })),
    );
    const length = points.length > 1 ? polylineLength(points) : 0;
    legs.push({
      floorId: g[start]!.floorId,
      points: points.length > 1 ? points : [points[0]!, points[0]!],
      offset,
      length,
    });
    offset += length;
    if (i < g.length)
      boundaries.push({
        connector: connectorBetween(
          pkg,
          ids[i - 1]!,
          ids[i]!,
          options.stepFree,
        ),
        from: g[i - 1]!.floorId,
        to: g[i]!.floorId,
      });
    start = i;
  }
  // Floors passed through on the stairs or in the lift (no walking there) are one floor change:
  // "Take the stairs up to Floor 4", not one step per floor.
  for (let i = legs.length - 2; i >= 1; i--) {
    const before = boundaries[i - 1]!,
      after = boundaries[i]!;
    const level = (id: string) => floorOf.get(id)?.level ?? 0;
    const sameWay =
      Math.sign(level(before.to) - level(before.from)) ===
      Math.sign(level(after.to) - level(after.from));
    if (
      legs[i]!.length < 1 &&
      sameWay &&
      before.connector?.kind === after.connector?.kind
    ) {
      before.to = after.to;
      boundaries.splice(i, 1);
      legs.splice(i, 1);
    }
  }
  const steps: Step[] = [];
  legs.forEach((leg, i) => {
    const last = i === legs.length - 1;
    const b = boundaries[i];
    const next = b ? floorOf.get(b.to) : undefined;
    const up =
      b && next ? next.level > (floorOf.get(b.from)?.level ?? 0) : true;
    const legSteps = buildSteps(leg.points, scenes[leg.floorId]!, destination);
    for (const s of legSteps) {
      if (s.kind === 'arrive' && !last) {
        const via = b?.connector ? connectorName[b.connector.kind] : 'stairs';
        steps.push({
          kind: up ? 'level-up' : 'level-down',
          text: `Take the ${via} ${up ? 'up' : 'down'} to ${next?.label ?? 'the next floor'}`,
          at: s.at,
          along: s.along + leg.offset,
          distance: 0,
          floorId: leg.floorId,
        });
        continue;
      }
      if (s.kind === 'depart' && i > 0) continue; // the floor change already says where to go
      steps.push({ ...s, along: s.along + leg.offset, floorId: leg.floorId });
    }
  });
  for (let i = 0; i < steps.length - 1; i++)
    steps[i]!.distance = Math.max(0, steps[i + 1]!.along - steps[i]!.along);
  return {
    legs,
    length: offset,
    distanceMetres: r.route.distanceMetres,
    steps,
  };
}

/**
 * Where a walker who changed floor most likely came out: the far end of the stairs or lift whose
 * near end is closest to where they were. Without a connector between the two floors, the node on
 * the new floor nearest to the same spot (floors share one frame).
 */
export function landingOnFloor(
  pkg: VenuePackage,
  fromFloorId: string,
  toFloorId: string,
  here: P,
): {
  nodeId: string;
  point: P;
  connectorKind: Connector['kind'] | null;
} | null {
  const node = new Map(pkg.nodes.map((n) => [n.id, n]));
  let best: {
    nodeId: string;
    point: P;
    connectorKind: Connector['kind'] | null;
    d: number;
  } | null = null;
  for (const c of pkg.connectors) {
    const ends = c.nodeIds.flatMap((id) => {
      const n = node.get(id);
      return n ? [n] : [];
    });
    const from = ends.filter((n) => n.floorId === fromFloorId);
    const to = ends.filter((n) => n.floorId === toFloorId);
    for (const a of from)
      for (const b of to) {
        const d = Math.hypot(a.x - here.x, a.y - here.y);
        if (!best || d < best.d)
          best = {
            nodeId: b.id,
            point: { x: b.x, y: b.y },
            connectorKind: c.kind,
            d,
          };
      }
  }
  if (best) {
    const { nodeId, point, connectorKind } = best;
    return { nodeId, point, connectorKind };
  }
  const routable = new Set(pkg.edges.flatMap((e) => [e.from, e.to]));
  const near = pkg.nodes
    .filter((n) => n.floorId === toFloorId && routable.has(n.id))
    .sort(
      (a, b) =>
        Math.hypot(a.x - here.x, a.y - here.y) -
        Math.hypot(b.x - here.x, b.y - here.y),
    )[0];
  return near
    ? { nodeId: near.id, point: { x: near.x, y: near.y }, connectorKind: null }
    : null;
}

/** Where a walker is after `walked` metres: floor, point and heading. */
export function positionOnJourney(
  j: Journey,
  walked: number,
): P & { floorId: string; headingRad: number; leg: number } {
  const w = Math.max(0, Math.min(j.length, walked));
  let leg = j.legs.findIndex((l) => w < l.offset + l.length - 1e-6);
  if (leg < 0) leg = j.legs.length - 1;
  const l = j.legs[leg]!;
  const p = pointAlong(l.points, w - l.offset);
  return { x: p.x, y: p.y, headingRad: p.headingRad, floorId: l.floorId, leg };
}

/**
 * Where a live walker is relative to the leg being walked (metres): `offLine` when further from
 * the line than the position is uncertain (at least 4 m); `behind` when on the line but well back
 * from the furthest point reached (walking towards the start); `missedTurn` when a turn lies just
 * around `walked`, so leaving the line there means carrying straight on past it.
 */
export function watchRoute(input: {
  leg: Leg;
  here: P;
  /** Position uncertainty (metres, one standard deviation), when known. */
  sigma: number | null;
  /** Furthest distance reached along the whole route. */
  walked: number;
  steps: Step[];
}) {
  const { leg, here, walked } = input;
  const pr = projectOnPolyline(leg.points, here);
  const along = leg.offset + pr.along;
  const tolerance = 2 * (input.sigma ?? 2);
  const offLine = pr.distance > Math.max(4, tolerance);
  return {
    along,
    distance: pr.distance,
    offLine,
    behind: !offLine && walked - along > Math.max(5, tolerance),
    missedTurn: input.steps.some(
      (s) =>
        /left|right/.test(s.kind) &&
        s.along > walked - 2 &&
        s.along < walked + 4,
    ),
  };
}
