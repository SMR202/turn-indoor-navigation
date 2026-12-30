import { describe, expect, it } from 'vitest';
import { parseVenuePackage, type VenuePackage } from '../schema';
import { wallCrossings } from '../geometry';
import {
  alignWalls,
  applySimilarity,
  wallSamples,
  type Similarity,
} from './align';
import { buildBuilding, levelFromRoomNumbers } from './build';

type P = { x: number; y: number };

/**
 * A synthetic 40 × 16 m floor in building coordinates: a corridor along y = 6…10, rooms to the
 * north and south, stairs at both ends of the corridor, an optional lift in the middle. `exported`
 * re-expresses it as a plan export would: its own origin and an estimated scale.
 */
function floor(opts: {
  level: number;
  roomDigit?: number;
  eastStairName?: string;
  lift?: boolean;
  exportAs?: Similarity; // building → export coordinates
  extraWall?: boolean;
}): VenuePackage {
  const id = `F${opts.level}`;
  const t = opts.exportAs ?? { scale: 1, rotationRad: 0, tx: 0, ty: 0 };
  const tp = (p: P) => {
    const q = applySimilarity(t, p);
    return { x: Math.round(q.x * 1e4) / 1e4, y: Math.round(q.y * 1e4) / 1e4 };
  };
  const seg = (a: P, b: P) => ({ from: tp(a), to: tp(b) });
  const walls = [
    seg({ x: 0, y: 0 }, { x: 40, y: 0 }),
    seg({ x: 40, y: 0 }, { x: 40, y: 16 }),
    seg({ x: 40, y: 16 }, { x: 0, y: 16 }),
    seg({ x: 0, y: 16 }, { x: 0, y: 0 }),
    seg({ x: 0, y: 6 }, { x: 38, y: 6 }),
    seg({ x: 2, y: 10 }, { x: 40, y: 10 }),
    ...[8, 16, 24, 32].map((x) => seg({ x, y: 10 }, { x, y: 16 })),
    ...[10, 20, 30].map((x) => seg({ x, y: 0 }, { x, y: 6 })),
    ...(opts.extraWall ? [seg({ x: 5, y: 12 }, { x: 5, y: 15 })] : []),
  ];
  const nodes = Array.from({ length: 20 }, (_, i) => ({
    id: `${id}:n${i}`,
    floorId: id,
    ...tp({ x: 1 + i * 2, y: 8 }),
  }));
  const edges = nodes.slice(1).map((n, i) => ({
    id: `${id}:e${i}`,
    from: nodes[i]!.id,
    to: n.id,
    distanceMetres: Math.hypot(n.x - nodes[i]!.x, n.y - nodes[i]!.y) + 0.001,
    bidirectional: true,
    stepFree: true,
  }));
  const digit = opts.roomDigit ?? opts.level;
  const rooms = [4, 12, 20, 28, 36].map((x, i) => ({
    id: `${id}:r${i}`,
    name: `C-${digit}0${i + 1}`,
    polygon: [
      tp({ x: x - 4, y: 10 }),
      tp({ x: x + 4, y: 10 }),
      tp({ x: x + 4, y: 16 }),
      tp({ x: x - 4, y: 16 }),
    ],
    labelPosition: tp({ x, y: 13 }),
    kind: 'room' as const,
  }));
  const box = (a: P, b: P) => [
    tp(a),
    tp({ x: b.x, y: a.y }),
    tp(b),
    tp({ x: a.x, y: b.y }),
  ];
  const pois = [
    ...rooms.map((r, i) => ({
      id: `${id}:p${i}`,
      name: r.name,
      category: 'room',
      nodeId: nodes[2 + i * 4]!.id,
    })),
    {
      id: `${id}:sw`,
      name: 'Stairs 1',
      category: 'stairs',
      nodeId: nodes[0]!.id,
    },
    {
      id: `${id}:se`,
      name: opts.eastStairName ?? 'Stairs 2',
      category: 'stairs',
      nodeId: nodes[19]!.id,
    },
    ...(opts.lift
      ? [
          {
            id: `${id}:lift`,
            name: 'Lift 1',
            category: 'lift',
            nodeId: nodes[11]!.id,
          },
        ]
      : []),
  ];
  const anchorNode = nodes[0]!;
  return parseVenuePackage({
    schemaVersion: 1,
    venueId: `test-${id}`,
    revision: 'r1',
    name: `Test ${id}`,
    provenance: {
      kind: 'synthetic',
      rights: 'Synthetic test data',
      description: 'test',
    },
    frame: {
      units: 'metres',
      axes: 'x-right-y-up',
      originDescription: 'export frame',
    },
    floors: [
      {
        id,
        label: id,
        level: opts.level,
        widthMetres: 60,
        heightMetres: 30,
        rooms,
        walkablePolygons: [box({ x: 0, y: 6 }, { x: 40, y: 10 })],
        walls,
        doors: [],
      },
    ],
    nodes,
    edges,
    pois,
    anchors: [
      {
        id: `anchor:${id}`,
        venueId: `test-${id}`,
        floorId: id,
        kind: 'manual',
        position: { x: anchorNode.x, y: anchorNode.y },
        label: `Stairs landing ${id}`,
        nodeId: anchorNode.id,
      },
    ],
    connectors: [],
  });
}

// Export frames: building → export. Each floor was traced at its own scale and origin.
const exports: Record<number, Similarity> = {
  0: { scale: 1 / 1.2, rotationRad: 0, tx: 4, ty: 2 },
  1: { scale: 1, rotationRad: 0, tx: 0, ty: 0 },
  2: { scale: 1 / 0.92, rotationRad: (1 * Math.PI) / 180, tx: 1.5, ty: 3 },
};
const invert = (t: Similarity): Similarity => {
  const s = 1 / t.scale,
    r = -t.rotationRad;
  const o = applySimilarity(
    { scale: s, rotationRad: r, tx: 0, ty: 0 },
    { x: t.tx, y: t.ty },
  );
  return { scale: s, rotationRad: r, tx: -o.x, ty: -o.y };
};

describe('alignWalls', { timeout: 30_000 }, () => {
  it('recovers a floor traced at another scale, origin and slight rotation', () => {
    const ref = floor({ level: 1 });
    const moved = floor({ level: 2, exportAs: exports[2] });
    const a = alignWalls(
      wallSamples(ref.floors[0]!),
      wallSamples(moved.floors[0]!),
    );
    const truth = invert(exports[2]!);
    expect(a.transform.scale).toBeCloseTo(truth.scale, 2);
    expect(
      Math.abs(a.transform.scale - truth.scale) / truth.scale,
    ).toBeLessThan(0.005);
    expect(a.transform.rotationRad).toBeCloseTo(truth.rotationRad, 2);
    // Check positions, not parameters: a corner lands within 5 cm.
    const corner = moved.floors[0]!.walls[0]!.from;
    const got = applySimilarity(a.transform, corner);
    const want = applySimilarity(truth, corner);
    expect(Math.hypot(got.x - want.x, got.y - want.y)).toBeLessThan(0.05);
    expect(a.matchedShare).toBeGreaterThan(0.95);
  });
  it('still aligns when one floor has an extra partition', () => {
    const ref = floor({ level: 1 });
    const moved = floor({ level: 0, exportAs: exports[0], extraWall: true });
    const a = alignWalls(
      wallSamples(ref.floors[0]!),
      wallSamples(moved.floors[0]!),
    );
    expect(a.transform.scale).toBeCloseTo(1.2, 2);
    expect(a.matchedShare).toBeGreaterThan(0.9);
  });
});

describe('buildBuilding', { timeout: 30_000 }, () => {
  const sources = [
    floor({
      level: 0,
      exportAs: exports[0],
      lift: true,
      eastStairName: 'Stairs 3',
    }),
    floor({ level: 1 }),
    floor({ level: 2, exportAs: exports[2], lift: true }),
  ];
  const manifest = {
    venueId: 'test-building',
    name: 'Test building',
    reference: 'test-F1',
    storeyHeightMetres: 4,
    floors: sources.map((s) => ({ source: s.venueId })),
  };
  const { venue, report } = buildBuilding(manifest, sources);

  it('makes one valid venue in one frame, with every floor in positive coordinates', () => {
    expect(venue.floors.map((f) => f.id)).toEqual(['F0', 'F1', 'F2']);
    expect(venue.floors.map((f) => f.elevationMetres)).toEqual([0, 4, 8]);
    expect(venue.supersedes).toEqual(['test-F0', 'test-F1', 'test-F2']);
    expect(wallCrossings(venue)).toEqual([]);
    // The west stairs landing sits at the same building point on every floor.
    const west = venue.floors.map((f) =>
      venue.nodes.find((n) => n.id === `${f.id}:n0`)!,
    );
    for (const n of west) {
      expect(n.x).toBeCloseTo(west[1]!.x, 1);
      expect(n.y).toBeCloseTo(west[1]!.y, 1);
    }
    expect(venue.anchors.every((a) => a.venueId === 'test-building')).toBe(
      true,
    );
  });

  it('links stairs by position even when their names differ, and infers a missing lift landing', () => {
    const stairs = report.cores.filter((c) => c.kind === 'stairs');
    expect(stairs).toHaveLength(2);
    for (const c of stairs)
      expect(c.landings.map((l) => l.floorId)).toEqual(['F0', 'F1', 'F2']);
    const lift = report.cores.find((c) => c.kind === 'lift')!;
    expect(
      lift.landings.map((l) => `${l.floorId}${l.inferred ? '?' : ''}`),
    ).toEqual(['F0', 'F1?', 'F2']);
    expect(lift.warnings.join(' ')).toMatch(/inferred/);
    const liftEdges = venue.edges.filter(
      (e) => e.connectorId === 'core:lift-1',
    );
    expect(liftEdges.every((e) => e.stepFree)).toBe(true);
    expect(
      venue.edges
        .filter((e) => e.connectorId?.startsWith('core:stairs'))
        .every((e) => !e.stepFree),
    ).toBe(true);
  });

  it('gives a new revision when an input changes', () => {
    const other = buildBuilding(
      { ...manifest, storeyHeightMetres: 3.5 },
      sources,
    );
    expect(other.venue.revision).not.toBe(venue.revision);
  });

  it('flags a floor whose room numbers say another level', () => {
    const swapped = floor({ level: 1, roomDigit: 2 });
    expect(levelFromRoomNumbers(swapped.floors[0]!)).toBe(2);
    const r = buildBuilding({ ...manifest, floors: [{ source: 'test-F1' }] }, [
      swapped,
    ]);
    expect(r.report.floors[0]!.warnings.join(' ')).toMatch(
      /room numbers say level 2/,
    );
  });
});
