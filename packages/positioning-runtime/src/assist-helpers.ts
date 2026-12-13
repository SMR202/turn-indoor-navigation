import type { FusionMap } from '@turn/positioning-core';
import { segmentsCross, type VenuePackage } from '@turn/venue-model';

export type P = { x: number; y: number };

export function buildFusionMap(
  venue: VenuePackage,
  floorId: string,
): FusionMap {
  const floor = venue.floors.find((f) => f.id === floorId) ?? venue.floors[0]!;
  const nodes = venue.nodes.filter((n) => n.floorId === floor.id);
  const ids = new Set(nodes.map((n) => n.id));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = venue.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return {
    floorId: floor.id,
    walls: floor.walls,
    walkable: [
      ...floor.walkablePolygons,
      ...doorwayConnectors(
        edges.map((e) => [byId.get(e.from)!, byId.get(e.to)!] as const),
        floor.walkablePolygons,
      ),
    ],
    // The walk graph lets the display show moves between rooms through doors, never through walls.
    graph: {
      nodes: nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
      edges: edges.map((e) => ({ from: e.from, to: e.to })),
    },
  };
}

/**
 * Plans often draw rooms as separate shapes with a wall-thick gap between them, so a doorway is
 * outside every walkable polygon and a filter that checks where each step lands would trap people
 * in rooms. Where a walk-graph edge leaves walkable space, add a door-wide strip along it; walls
 * still block everything else.
 */
export function doorwayConnectors(
  edges: readonly (readonly [P, P])[],
  walkable: P[][],
  halfWidth = 0.4,
): P[][] {
  const walk = (p: P) => walkable.some((poly) => inside(p, poly));
  const out: P[][] = [];
  for (const [a, b] of edges) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.05) continue;
    const ux = (b.x - a.x) / len,
      uy = (b.y - a.y) / len;
    const n = Math.ceil(len / 0.05);
    let start = -1;
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * len;
      const off = !walk({ x: a.x + ux * t, y: a.y + uy * t });
      if (off && start < 0) start = t;
      if ((!off || i === n) && start >= 0) {
        const t0 = Math.max(0, start - 0.15),
          t1 = Math.min(len, (off ? t : t - len / n) + 0.15);
        const c = (t: number, side: number) => ({
          x: a.x + ux * t - uy * halfWidth * side,
          y: a.y + uy * t + ux * halfWidth * side,
        });
        out.push([c(t0, 1), c(t1, 1), c(t1, -1), c(t0, -1)]);
        start = -1;
      }
    }
  }
  return out;
}

/** Nearest routing node to a point that can be reached in a straight line without crossing a wall. */
export function nearestRoutableNode(
  venue: VenuePackage,
  floorId: string,
  p: P,
) {
  const floor = venue.floors.find((f) => f.id === floorId);
  const nodes = venue.nodes.filter((n) => n.floorId === floorId);
  // Nearest first (a stable sort keeps the earlier node on a tie), so the first node with a clear
  // line is the answer. Testing every node against every wall cost nodes x walls segment checks on
  // each position update (a second or a third of a second apart while walking), which stalled the
  // JavaScript thread on plan-derived floors with thousands of each.
  const byDistance = nodes
    .map((n) => ({ n, d: Math.hypot(n.x - p.x, n.y - p.y) }))
    .sort((a, b) => a.d - b.d);
  const walls = floor?.walls ?? [];
  for (const { n } of byDistance)
    if (!walls.some((w) => segmentsCross(p as never, n, w.from, w.to)))
      return n;
  return byDistance[0]?.n as (typeof nodes)[number];
}

export function nearestAnchor(venue: VenuePackage, floorId: string, p: P) {
  const anchors = venue.anchors.filter((a) => a.floorId === floorId);
  return anchors.reduce((best, a) =>
    Math.hypot(a.position.x - p.x, a.position.y - p.y) <
    Math.hypot(best.position.x - p.x, best.position.y - p.y)
      ? a
      : best,
  );
}

function inside(p: P, polygon: P[]) {
  let c = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!,
      b = polygon[j]!;
    if (
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    )
      c = !c;
  }
  return c;
}
export function roomNameAt(
  venue: VenuePackage,
  floorId: string,
  p: P,
): string | null {
  const floor = venue.floors.find((f) => f.id === floorId);
  const room = floor?.rooms.find(
    (r) => r.kind !== 'fixture' && inside(p, r.polygon),
  );
  return room?.name ?? null;
}

export type RoomBelief = {
  roomId: string;
  name: string;
  /** Share of the filter's hypotheses in this room (0–1). */
  probability: number;
  /** Area-weighted centre and a spread that covers most of the room (metres). */
  centre: P;
  radius: number;
};

/** Centroid and covering radius of a simple polygon. */
export function roomCentre(polygon: P[]): { centre: P; radius: number } {
  let a = 0,
    cx = 0,
    cy = 0;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const p = polygon[j]!,
      q = polygon[i]!;
    const f = p.x * q.y - q.x * p.y;
    a += f;
    cx += (p.x + q.x) * f;
    cy += (p.y + q.y) * f;
  }
  const centre =
    Math.abs(a) < 1e-9
      ? {
          x: polygon.reduce((s, p) => s + p.x, 0) / polygon.length,
          y: polygon.reduce((s, p) => s + p.y, 0) / polygon.length,
        }
      : { x: cx / (3 * a), y: cy / (3 * a) };
  return { centre, radius: Math.sqrt(Math.abs(a) / 2 / Math.PI) };
}

/**
 * Which rooms the walker is probably in: the filter's hypotheses summed per named room of the
 * floor, most likely first. Hypotheses outside every room (doorways, gaps) are left out.
 */
export function roomBelief(
  venue: VenuePackage,
  floorId: string,
  points: { x: number; y: number; w: number }[],
): RoomBelief[] {
  const floor = venue.floors.find((f) => f.id === floorId);
  if (!floor) return [];
  const rooms = floor.rooms.filter((r) => r.kind !== 'fixture' && r.name);
  const mass = new Map<string, number>();
  for (const p of points) {
    const room = rooms.find((r) => inside(p, r.polygon));
    if (room) mass.set(room.id, (mass.get(room.id) ?? 0) + p.w);
  }
  return rooms
    .filter((r) => mass.has(r.id))
    .map((r) => ({
      roomId: r.id,
      name: r.name,
      probability: mass.get(r.id)!,
      ...roomCentre(r.polygon),
    }))
    .sort((a, b) => b.probability - a.probability);
}

/** Route polyline from the closest point on the route to its end (what is left to walk). */
export function remainingRoute(route: P[], position: P): P[] {
  if (route.length < 2) return route;
  let best = { index: 0, t: 0, dist: Infinity, point: route[0]! };
  for (let i = 0; i + 1 < route.length; i++) {
    const a = route[i]!,
      b = route[i + 1]!;
    const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const t =
      l2 === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              ((position.x - a.x) * (b.x - a.x) +
                (position.y - a.y) * (b.y - a.y)) /
                l2,
            ),
          );
    const point = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
    const dist = Math.hypot(position.x - point.x, position.y - point.y);
    if (dist < best.dist) best = { index: i, t, dist, point };
  }
  return [best.point, ...route.slice(best.index + 1)];
}

/** Heading (radians, +x counter-clockwise) from a position toward the first route point at least `minMetres` away. */
export function headingAlongRoute(
  route: P[],
  position: P,
  minMetres = 1,
): number | null {
  const target = route.find(
    (p) => Math.hypot(p.x - position.x, p.y - position.y) >= minMetres,
  );
  return target
    ? Math.atan2(target.y - position.y, target.x - position.x)
    : null;
}

/** Walking time at a relaxed indoor pace. */
export function etaMinutes(metres: number, metresPerSecond = 1.1) {
  return Math.max(1, Math.round(metres / metresPerSecond / 60));
}
