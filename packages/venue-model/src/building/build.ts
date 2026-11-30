import { VERTICAL_COST } from '../merge-floors';
import { parseVenuePackage, type VenuePackage } from '../schema';
import {
  alignWalls,
  applySimilarity,
  identity,
  wallSamples,
  type Alignment,
  type Similarity,
} from './align';
import {
  findCoreCandidates,
  groupCores,
  type Core,
  type CoreCandidate,
  type CoreOptions,
} from './cores';

type P = { x: number; y: number };

/** Hand-edited recipe for one building: which floor exports, and what the site visit taught us. */
export type BuildingManifest = {
  venueId: string;
  name: string;
  /** Source venue id of the floor the others are aligned to (prefer one with a measured scale). */
  reference: string;
  /** Storey height for floor sensing, metres (default 3.6); measured on site if possible. */
  storeyHeightMetres?: number;
  floors: {
    /** Source venue id (one TURN-Mapper floor export). */
    source: string;
    /** Corrects the export's level (for example two floors exported swapped). */
    level?: number;
    label?: string;
    elevationMetres?: number;
    /** A transform fixed by hand instead of the automatic alignment. */
    transform?: { scale: number; rotationDeg: number; tx: number; ty: number };
  }[];
  cores?: CoreOptions & {
    /** Candidate refs ("<floorId>:<id>") that are not stairs or lifts after all. */
    exclude?: string[];
    /** Landings seen on site that the exports lack (building coordinates, as in the report). */
    add?: {
      floorId: string;
      kind: 'stairs' | 'lift' | 'escalator' | 'ramp';
      x: number;
      y: number;
      name?: string;
    }[];
    /** How far a stairs or lift room may be from the walk graph, metres (default 6). */
    roomReachMetres?: number;
    /** Fill a floor a core skips with the nearest walk node to the core (default true). */
    inferMissingLandings?: boolean;
  };
};

export type FloorReport = {
  source: string;
  floorId: string;
  label: string;
  level: number;
  alignment: Alignment | null;
  /** The transform used, from the source floor to the building frame (shift included). */
  transform: Similarity;
  fixedByHand: boolean;
  warnings: string[];
};
export type BuildingReport = {
  floors: FloorReport[];
  cores: Core[];
  unlinked: CoreCandidate[];
  warnings: string[];
};

/** FNV-1a, enough to make a revision id change whenever an input changes. */
function hash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
const compose = (outer: Similarity, inner: Similarity): Similarity => {
  const o = applySimilarity(outer, applySimilarity(inner, { x: 0, y: 0 }));
  return {
    scale: outer.scale * inner.scale,
    rotationRad: outer.rotationRad + inner.rotationRad,
    tx: o.x,
    ty: o.y,
  };
};
const round = (v: number) => Math.round(v * 1000) / 1000;

/** What visitors call a floor: "Basement", "Ground floor", "Floor 3". */
export function floorName(level: number) {
  if (level === 0) return 'Ground floor';
  if (level === -1) return 'Basement';
  return level < 0 ? `Basement ${-level}` : `Floor ${level}`;
}

/**
 * The floor digit room numbers suggest ("C-305" → 3), when most numbered rooms agree; null when
 * the rooms are not numbered that way. Catches floors exported with the wrong level.
 */
export function levelFromRoomNumbers(
  floor: VenuePackage['floors'][number],
): number | null {
  const digits: number[] = [];
  for (const r of floor.rooms) {
    const m = /^[A-Z][-\s]?(\d)(\d\d)[A-Z]?\b/i.exec(r.name.trim());
    if (m) digits.push(Number(m[1]));
  }
  if (digits.length < 3) return null;
  const counts = new Map<number, number>();
  for (const d of digits) counts.set(d, (counts.get(d) ?? 0) + 1);
  const [digit, n] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return n / digits.length >= 0.6 ? digit : null;
}

/**
 * Builds one multi-floor venue from single-floor exports: aligns every floor onto the reference
 * floor's walls, shifts the building so all coordinates are positive, finds stairs and lifts by
 * position across floors, and links them with connectors. Source packages are not changed.
 */
export function buildBuilding(
  manifest: BuildingManifest,
  sources: VenuePackage[],
): { venue: VenuePackage; report: BuildingReport } {
  const byId = new Map(sources.map((s) => [s.venueId, s]));
  const warnings: string[] = [];
  const ref = byId.get(manifest.reference);
  if (!ref) throw new Error(`Reference floor ${manifest.reference} not found`);
  const refSamples = wallSamples(ref.floors[0]!);

  // 1. Align each floor.
  const floors: FloorReport[] = manifest.floors.map((mf) => {
    const src = byId.get(mf.source);
    if (!src) throw new Error(`Floor ${mf.source} not found`);
    if (src.floors.length !== 1)
      throw new Error(
        `${mf.source} has ${src.floors.length} floors; expected one`,
      );
    const f = src.floors[0]!;
    const level = mf.level ?? f.level;
    const fw: string[] = [];
    const hinted = levelFromRoomNumbers(f);
    if (hinted !== null && hinted !== level)
      fw.push(
        `room numbers say level ${hinted}, the floor is set to level ${level}${mf.level === undefined ? ' (check the export, or set "level" in the manifest)' : ''}`,
      );
    let alignment: Alignment | null = null;
    let transform = identity;
    if (mf.transform)
      transform = {
        scale: mf.transform.scale,
        rotationRad: (mf.transform.rotationDeg * Math.PI) / 180,
        tx: mf.transform.tx,
        ty: mf.transform.ty,
      };
    else if (mf.source !== manifest.reference) {
      alignment = alignWalls(refSamples, wallSamples(f));
      transform = alignment.transform;
      if (alignment.matchedShare < 0.45)
        fw.push(
          `only ${Math.round(alignment.matchedShare * 100)}% of walls match the reference: check the overlay, or fix the transform by hand`,
        );
      if (alignment.medianGapMetres > 0.35)
        fw.push(
          `walls sit ${alignment.medianGapMetres.toFixed(2)} m from the reference (median)`,
        );
    }
    return {
      source: mf.source,
      floorId: f.id,
      label: mf.label ?? floorName(level),
      level,
      alignment,
      transform,
      fixedByHand: Boolean(mf.transform),
      warnings: fw,
    };
  });
  if (new Set(floors.map((f) => f.level)).size !== floors.length)
    warnings.push('two floors share a level');

  // 2. Shift so that everything is at least 1 m inside positive coordinates.
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const fr of floors) {
    const src = byId.get(fr.source)!;
    const f = src.floors[0]!;
    const pts: P[] = [
      ...f.walls.flatMap((w) => [w.from, w.to]),
      ...f.rooms.flatMap((r) => r.polygon),
      ...f.walkablePolygons.flat(),
      ...src.nodes,
    ];
    for (const p of pts) {
      const q = applySimilarity(fr.transform, p);
      minX = Math.min(minX, q.x);
      minY = Math.min(minY, q.y);
      maxX = Math.max(maxX, q.x);
      maxY = Math.max(maxY, q.y);
    }
  }
  const shift: Similarity = {
    scale: 1,
    rotationRad: 0,
    tx: 1 - minX,
    ty: 1 - minY,
  };
  for (const fr of floors) fr.transform = compose(shift, fr.transform);
  const width = round(maxX - minX + 2),
    height = round(maxY - minY + 2);

  // 3. Transform every floor.
  const storey = manifest.storeyHeightMetres ?? 3.6;
  const out: VenuePackage = {
    schemaVersion: 1,
    venueId: manifest.venueId,
    revision: '',
    name: manifest.name,
    supersedes: floors.map((f) => f.source),
    provenance: {
      kind: 'plan-derived',
      rights: ref.provenance.rights,
      description: `Built by the TURN building builder from ${floors.length} single-floor exports (${floors.map((f) => f.source).join(', ')}), aligned on ${manifest.reference}.`,
      notes: [],
    },
    frame: {
      units: 'metres',
      axes: 'x-right-y-up',
      originDescription: `Building frame: ${manifest.reference}'s plan frame, shifted so every floor lies at positive coordinates.`,
    },
    floors: [],
    nodes: [],
    edges: [],
    pois: [],
    anchors: [],
    testCourses: [],
    connectors: [],
    assets: [],
  };
  for (const fr of [...floors].sort((a, b) => a.level - b.level)) {
    const src = byId.get(fr.source)!;
    const f = src.floors[0]!;
    const t = fr.transform;
    const tp = (p: P) => {
      const q = applySimilarity(t, p);
      return { x: round(q.x), y: round(q.y) };
    };
    const mf = manifest.floors.find((m) => m.source === fr.source)!;
    out.floors.push({
      ...f,
      label: fr.label,
      level: fr.level,
      elevationMetres: mf.elevationMetres ?? round(fr.level * storey),
      widthMetres: width,
      heightMetres: height,
      windows: f.windows.map((w) => ({ ...w, from: tp(w.from), to: tp(w.to) })),
      rooms: f.rooms.map((r) => ({
        ...r,
        polygon: r.polygon.map(tp),
        labelPosition: tp(r.labelPosition),
      })),
      walkablePolygons: f.walkablePolygons.map((poly) => poly.map(tp)),
      walls: f.walls.map((w) => ({ from: tp(w.from), to: tp(w.to) })),
      doors: f.doors.map((d) => ({
        ...d,
        position: tp(d.position),
        widthMetres: round(d.widthMetres * t.scale),
      })),
    });
    const nodes = new Map<string, P>();
    for (const n of src.nodes) {
      const q = tp(n);
      nodes.set(n.id, q);
      out.nodes.push({ ...n, ...q });
    }
    for (const e of src.edges) {
      const a = nodes.get(e.from),
        b = nodes.get(e.to);
      const geometric = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
      out.edges.push({
        ...e,
        distanceMetres: round(
          Math.max(e.distanceMetres * t.scale, geometric + 0.001),
        ),
      });
    }
    out.pois.push(...src.pois);
    out.anchors.push(
      ...src.anchors.map((a) => ({
        ...a,
        venueId: manifest.venueId,
        position: nodes.get(a.nodeId) ?? tp(a.position),
      })),
    );
    if (f.id !== fr.floorId) warnings.push(`floor id mismatch on ${fr.source}`);
    for (const c of src.connectors)
      warnings.push(
        `${fr.source}: its own connector ${c.id} was dropped (one floor only)`,
      );
  }

  // 4. Stairs and lifts.
  const partial = out;
  const candidates = findCoreCandidates(partial, manifest.cores);
  const { cores, unlinked } = groupCores(
    candidates,
    out.floors.map((f) => f.level),
    manifest.cores,
  );
  const infer = manifest.cores?.inferMissingLandings !== false;
  const floorsByLevel = [...out.floors].sort((a, b) => a.level - b.level);
  for (const core of cores) {
    if (!infer) continue;
    const filled: Core['landings'] = [];
    for (let i = 0; i < core.landings.length; i++) {
      const cur = core.landings[i]!;
      filled.push(cur);
      const next = core.landings[i + 1];
      if (!next) continue;
      const between = floorsByLevel.filter(
        (f) => f.level > cur.level && f.level < next.level,
      );
      for (const f of between) {
        const k = (f.level - cur.level) / (next.level - cur.level);
        const at = {
          x: cur.point.x + (next.point.x - cur.point.x) * k,
          y: cur.point.y + (next.point.y - cur.point.y) * k,
        };
        let best: VenuePackage['nodes'][number] | null = null,
          bestD = 4;
        for (const n of out.nodes)
          if (n.floorId === f.id) {
            const d = Math.hypot(n.x - at.x, n.y - at.y);
            if (d < bestD) {
              bestD = d;
              best = n;
            }
          }
        if (best) {
          filled.push({
            ref: `${f.id}:inferred`,
            floorId: f.id,
            level: f.level,
            kind: core.kind,
            name: core.label,
            point: { x: best.x, y: best.y },
            nodeId: best.id,
            inferred: true,
          });
          core.warnings.push(
            `${core.kind} landing on ${f.label} inferred at node ${best.id} (${bestD.toFixed(1)} m from the shaft line): confirm on site`,
          );
        }
      }
    }
    core.landings = filled;
  }
  for (const core of cores) {
    const landings = core.landings.filter(
      (l, i, all) => all.findIndex((m) => m.nodeId === l.nodeId) === i,
    );
    out.connectors.push({
      id: `core:${core.id}`,
      kind: core.kind,
      nodeIds: landings.map((l) => l.nodeId),
    });
    for (let i = 1; i < landings.length; i++) {
      const a = landings[i - 1]!,
        b = landings[i]!;
      const levels = Math.max(1, Math.abs(b.level - a.level));
      out.edges.push({
        id: `core:${core.id}:${a.floorId}~${b.floorId}`,
        from: a.nodeId,
        to: b.nodeId,
        distanceMetres: VERTICAL_COST[core.kind] * levels,
        bidirectional: true,
        stepFree: core.kind === 'lift' || core.kind === 'ramp',
        connectorId: `core:${core.id}`,
      });
    }
  }
  for (const u of unlinked)
    warnings.push(
      `${u.kind} "${u.name}" on ${u.floorId} links to no other floor`,
    );

  // Start points on the ground floor first: apps start a visitor at the first one.
  const levelOf = new Map(out.floors.map((f) => [f.id, f.level]));
  out.anchors.sort(
    (a, b) =>
      Math.abs(levelOf.get(a.floorId) ?? 0) -
      Math.abs(levelOf.get(b.floorId) ?? 0),
  );
  const report: BuildingReport = { floors, cores, unlinked, warnings };
  out.provenance.notes = [
    ...floors.map((f) =>
      f.alignment
        ? `${f.floorId}: aligned to ${manifest.reference}, scale ×${f.alignment.transform.scale.toFixed(3)}, ${Math.round(f.alignment.matchedShare * 100)}% walls matched, median gap ${f.alignment.medianGapMetres.toFixed(2)} m`
        : `${f.floorId}: ${f.fixedByHand ? 'transform set by hand' : 'reference floor'}`,
    ),
    ...cores.map(
      (c) =>
        `${c.id} (${c.label}): ${c.landings.map((l) => l.floorId + (l.inferred ? '?' : '')).join(' → ')}`,
    ),
  ];
  // The revision follows the output, so a builder change that moves anything republishes it.
  out.revision = `building-${hash(JSON.stringify(out))}`;
  return { venue: parseVenuePackage(out), report };
}
