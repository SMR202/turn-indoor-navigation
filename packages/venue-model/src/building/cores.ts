import type { VenuePackage } from '../schema';

type P = { x: number; y: number };
type Kind = VenuePackage['connectors'][number]['kind'];
type Node = VenuePackage['nodes'][number];

/** A stairs or lift landing found on one floor, in building coordinates. */
export type CoreCandidate = {
  /** Where it came from, for the report and for manifest exclusions: "<floorId>:<poi or room id>". */
  ref: string;
  floorId: string;
  level: number;
  kind: Kind;
  name: string;
  point: P;
  /** The walk-graph node a person stands on at this landing. */
  nodeId: string;
  /** Why this landing needs a look (far from the walk graph, added by hand). */
  note?: string;
};

/** A vertical core: one stair or lift shaft with a landing on each floor it serves. */
export type Core = {
  id: string;
  kind: Kind;
  /** The source name most landings use ("Stairs 2"). */
  label: string;
  landings: (CoreCandidate & { inferred?: boolean })[];
  warnings: string[];
};

export type CandidateOptions = {
  /** Candidate refs ("<floorId>:<id>") that are not stairs or lifts after all. */
  exclude?: string[];
  /** Landings found on site that the export lacks: the nearest walk node to the point is used. */
  add?: { floorId: string; kind: Kind; x: number; y: number; name?: string }[];
  /** How far a stairs or lift room may be from the walk graph, metres (default 6). */
  roomReachMetres?: number;
};

export function kindOf(text: string): Kind | null {
  const t = text.toLowerCase();
  if (/escalator/.test(t)) return 'escalator';
  if (/lift|elevator/.test(t)) return 'lift';
  if (/ramp/.test(t)) return 'ramp';
  if (/stair|step/.test(t)) return 'stairs';
  return null;
}

function centroid(poly: P[]): P {
  return {
    x: poly.reduce((s, p) => s + p.x, 0) / poly.length,
    y: poly.reduce((s, p) => s + p.y, 0) / poly.length,
  };
}
function inside(p: P, poly: P[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!,
      b = poly[j]!;
    if (
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    )
      c = !c;
  }
  return c;
}
const dist = (a: P, b: P) => Math.hypot(a.x - b.x, a.y - b.y);
function nearestNode(
  nodes: Node[],
  p: P,
  d: (n: Node) => number = (n) => dist(n, p),
) {
  let best: Node | null = null,
    bestD = Infinity;
  for (const n of nodes) {
    const x = d(n);
    if (x < bestD) {
      bestD = x;
      best = n;
    }
  }
  return best ? { node: best, distance: bestD } : null;
}

/**
 * Stairs and lifts on every floor of a package whose floors share one frame: places (POIs) of a
 * stairs or lift category first, as their node is the landing; then rooms named or marked as
 * stairs or lifts that no such place stands in or near; then landings added in the manifest.
 */
export function findCoreCandidates(
  venue: VenuePackage,
  options: CandidateOptions = {},
): CoreCandidate[] {
  const exclude = options.exclude ?? [];
  const reach = options.roomReachMetres ?? 6;
  const nodes = new Map(venue.nodes.map((n) => [n.id, n]));
  const out: CoreCandidate[] = [];
  for (const floor of venue.floors) {
    const here: CoreCandidate[] = [];
    for (const poi of venue.pois) {
      const node = nodes.get(poi.nodeId);
      if (!node || node.floorId !== floor.id) continue;
      if (!/stair|lift|elevator|escalator|ramp/i.test(poi.category)) continue;
      const kind = kindOf(poi.category) ?? kindOf(poi.name);
      if (!kind) continue;
      here.push({
        ref: `${floor.id}:${poi.id}`,
        floorId: floor.id,
        level: floor.level,
        kind,
        name: poi.name,
        point: { x: node.x, y: node.y },
        nodeId: node.id,
      });
    }
    const floorNodes = venue.nodes.filter((n) => n.floorId === floor.id);
    for (const room of floor.rooms) {
      const kind =
        kindOf(room.name) ?? (room.kind === 'stairs' ? 'stairs' : null);
      if (!kind) continue;
      const c = centroid(room.polygon);
      const covered = here.some(
        (h) =>
          h.kind === kind &&
          (inside(h.point, room.polygon) || dist(h.point, c) < 6),
      );
      if (covered) continue;
      // The landing: a node inside the room, else the nearest node within reach of its outline.
      const hit = nearestNode(floorNodes, c, (n) =>
        inside(n, room.polygon)
          ? 0
          : Math.min(...room.polygon.map((p) => dist(p, n))),
      );
      if (!hit || hit.distance > reach) continue;
      here.push({
        ref: `${floor.id}:${room.id}`,
        floorId: floor.id,
        level: floor.level,
        kind,
        name: room.name,
        point: c,
        nodeId: hit.node.id,
        ...(hit.distance > 2
          ? { note: `landing ${hit.distance.toFixed(1)} m from the room` }
          : {}),
      });
    }
    for (const [i, a] of (options.add ?? []).entries()) {
      if (a.floorId !== floor.id) continue;
      const hit = nearestNode(floorNodes, a);
      if (!hit) continue;
      here.push({
        ref: `${floor.id}:added-${i + 1}`,
        floorId: floor.id,
        level: floor.level,
        kind: a.kind,
        name: a.name ?? (a.kind === 'lift' ? 'Lift' : 'Stairs'),
        point: { x: a.x, y: a.y },
        nodeId: hit.node.id,
        note: `added in the manifest (walk node ${hit.distance.toFixed(1)} m away)`,
      });
    }
    out.push(...here.filter((h) => !exclude.includes(h.ref)));
  }
  return out;
}

export type CoreOptions = {
  /** Largest distance between landings of one core on consecutive floors, metres (default 5; lifts 6). */
  linkRadiusMetres?: number;
  /** Floors a core may skip where no landing is labelled (default 2); the report flags each gap. */
  maxSkippedFloors?: number;
};

/**
 * Groups landings into cores floor by floor, bottom up: each landing joins the nearest core of its
 * kind whose last landing is close enough and at most `maxSkippedFloors` floors below, else it
 * starts a new core. Names are ignored on purpose: the same stair is "Stairs 1" on one floor and
 * "Stairs 3" on another.
 */
export function groupCores(
  candidates: CoreCandidate[],
  levels: number[],
  options: CoreOptions = {},
): { cores: Core[]; unlinked: CoreCandidate[] } {
  // A building with at most one lift landing per floor has one lift shaft: its landings are
  // linked even when the exports place them far apart (a lift lobby drawn as a large room).
  const perFloor = new Map<number, number>();
  for (const c of candidates)
    if (c.kind === 'lift')
      perFloor.set(c.level, (perFloor.get(c.level) ?? 0) + 1);
  const singleLift = [...perFloor.values()].every((n) => n <= 1);
  const radiusFor = (kind: Kind) =>
    options.linkRadiusMetres ?? (kind === 'lift' ? (singleLift ? 15 : 6) : 5);
  const maxSkip = options.maxSkippedFloors ?? 2;
  const order = [...new Set(levels)].sort((a, b) => a - b);
  const rank = new Map(order.map((l, i) => [l, i]));
  const open: Core[] = [];
  for (const level of order) {
    const here = candidates.filter((c) => c.level === level);
    // Same kind on the same floor within 2 m is one landing (a place and a room for one lift).
    const landings: CoreCandidate[] = [];
    for (const c of here)
      if (
        !landings.some((l) => l.kind === c.kind && dist(l.point, c.point) < 2)
      )
        landings.push(c);
    const pairs: { core: Core; cand: CoreCandidate; d: number }[] = [];
    for (const core of open) {
      const last = core.landings[core.landings.length - 1]!;
      const gap = rank.get(level)! - rank.get(last.level)! - 1;
      if (gap > maxSkip) continue;
      for (const cand of landings)
        if (cand.kind === core.kind) {
          const d = dist(cand.point, last.point);
          if (d <= radiusFor(cand.kind)) pairs.push({ core, cand, d });
        }
    }
    pairs.sort((a, b) => a.d - b.d);
    const usedCore = new Set<Core>(),
      usedCand = new Set<CoreCandidate>();
    for (const p of pairs) {
      if (usedCore.has(p.core) || usedCand.has(p.cand)) continue;
      usedCore.add(p.core);
      usedCand.add(p.cand);
      p.core.landings.push(p.cand);
    }
    for (const cand of landings)
      if (!usedCand.has(cand))
        open.push({
          id: '',
          kind: cand.kind,
          label: cand.name,
          landings: [cand],
          warnings: [],
        });
  }
  const cores = open.filter((c) => c.landings.length > 1);
  const unlinked = open
    .filter((c) => c.landings.length === 1)
    .map((c) => c.landings[0]!);
  // Stable ids by kind, then along x, then by first level.
  cores.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      meanX(a) - meanX(b) ||
      a.landings[0]!.level - b.landings[0]!.level,
  );
  const counts = new Map<string, number>();
  for (const core of cores) {
    const n = (counts.get(core.kind) ?? 0) + 1;
    counts.set(core.kind, n);
    core.id = `${core.kind}-${n}`;
    const names = new Map<string, number>();
    for (const l of core.landings)
      names.set(l.name, (names.get(l.name) ?? 0) + 1);
    core.label = [...names].sort((a, b) => b[1] - a[1])[0]![0];
    for (const l of core.landings)
      if (l.note) core.warnings.push(`${l.floorId}: ${l.note}`);
    if (
      core.kind === 'lift' &&
      singleLift &&
      options.linkRadiusMetres === undefined
    ) {
      let far = 0;
      for (let i = 1; i < core.landings.length; i++)
        far = Math.max(
          far,
          dist(core.landings[i]!.point, core.landings[i - 1]!.point),
        );
      if (far > 6)
        core.warnings.push(
          `one lift per floor, so its landings are linked as one shaft although they lie up to ${far.toFixed(1)} m apart: confirm the lift's stops on site`,
        );
    }
    for (let i = 1; i < core.landings.length; i++) {
      const skipped =
        rank.get(core.landings[i]!.level)! -
        rank.get(core.landings[i - 1]!.level)! -
        1;
      if (skipped > 0)
        core.warnings.push(
          `no ${core.kind} landing labelled on ${skipped} floor(s) between ${core.landings[i - 1]!.floorId} and ${core.landings[i]!.floorId}`,
        );
    }
  }
  return { cores, unlinked };
}
const meanX = (c: Core) =>
  c.landings.reduce((s, l) => s + l.point.x, 0) / c.landings.length;
