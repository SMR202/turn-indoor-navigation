import type { VenuePackage } from '../schema';

type P = { x: number; y: number };
type Floor = VenuePackage['floors'][number];

/** A similarity transform: scale, rotate about the origin, then shift (metres). */
export type Similarity = {
  scale: number;
  rotationRad: number;
  tx: number;
  ty: number;
};
export const identity: Similarity = { scale: 1, rotationRad: 0, tx: 0, ty: 0 };

export function applySimilarity(t: Similarity, p: P): P {
  const c = Math.cos(t.rotationRad),
    s = Math.sin(t.rotationRad);
  return {
    x: t.scale * (c * p.x - s * p.y) + t.tx,
    y: t.scale * (s * p.x + c * p.y) + t.ty,
  };
}

/** Points every `step` metres along a floor's walls: the shape used to align floors. */
export function wallSamples(floor: Pick<Floor, 'walls'>, step = 0.4): P[] {
  const out: P[] = [];
  for (const w of floor.walls) {
    const len = Math.hypot(w.to.x - w.from.x, w.to.y - w.from.y);
    const k = Math.max(1, Math.round(len / step));
    for (let i = 0; i <= k; i++)
      out.push({
        x: w.from.x + ((w.to.x - w.from.x) * i) / k,
        y: w.from.y + ((w.to.y - w.from.y) * i) / k,
      });
  }
  return out;
}

/** Uniform grid for nearest-point queries. */
class PointGrid {
  private cells = new Map<string, P[]>();
  constructor(
    points: P[],
    private size = 1,
  ) {
    for (const p of points) {
      const k = this.key(Math.floor(p.x / size), Math.floor(p.y / size));
      let cell = this.cells.get(k);
      if (!cell) this.cells.set(k, (cell = []));
      cell.push(p);
    }
  }
  private key(i: number, j: number) {
    return `${i},${j}`;
  }
  /** Nearest point within `maxDistance`, or null. */
  nearest(p: P, maxDistance: number): { point: P; distance: number } | null {
    const ci = Math.floor(p.x / this.size),
      cj = Math.floor(p.y / this.size);
    const reach = Math.ceil(maxDistance / this.size);
    let best: P | null = null,
      bestD = maxDistance;
    for (let i = ci - reach; i <= ci + reach; i++)
      for (let j = cj - reach; j <= cj + reach; j++)
        for (const q of this.cells.get(this.key(i, j)) ?? []) {
          const d = Math.hypot(q.x - p.x, q.y - p.y);
          if (d <= bestD) {
            bestD = d;
            best = q;
          }
        }
    return best ? { point: best, distance: bestD } : null;
  }
}

/** Least-squares similarity taking `from` onto `to` (Umeyama), optionally without rotation. */
export function fitSimilarity(
  to: P[],
  from: P[],
  allowRotation = true,
): Similarity {
  const n = to.length;
  let ax = 0,
    ay = 0,
    bx = 0,
    by = 0;
  for (let i = 0; i < n; i++) {
    ax += to[i]!.x / n;
    ay += to[i]!.y / n;
    bx += from[i]!.x / n;
    by += from[i]!.y / n;
  }
  let sxx = 0,
    sxy = 0,
    syx = 0,
    syy = 0,
    vb = 0;
  for (let i = 0; i < n; i++) {
    const px = to[i]!.x - ax,
      py = to[i]!.y - ay,
      qx = from[i]!.x - bx,
      qy = from[i]!.y - by;
    sxx += px * qx;
    sxy += px * qy;
    syx += py * qx;
    syy += py * qy;
    vb += qx * qx + qy * qy;
  }
  const rotationRad = allowRotation ? Math.atan2(syx - sxy, sxx + syy) : 0;
  const c = Math.cos(rotationRad),
    s = Math.sin(rotationRad);
  const scale = vb > 0 ? ((sxx + syy) * c + (syx - sxy) * s) / vb : 1;
  return {
    scale,
    rotationRad,
    tx: ax - scale * (c * bx - s * by),
    ty: ay - scale * (s * bx + c * by),
  };
}

export type Alignment = {
  transform: Similarity;
  /** Share of the moving floor's wall samples within 0.5 m of the reference walls. */
  matchedShare: number;
  /** Median distance of the matched samples, metres. */
  medianGapMetres: number;
};

export type AlignOptions = {
  /** Largest rotation accepted (radians); beyond it the fit is redone without rotation. Default 5°. */
  maxRotationRad?: number;
  /** Starting scales tried (default 0.8–1.25). */
  scales?: number[];
  /** Starting shifts tried in x and y, metres (default −8…8 by 4). */
  shifts?: number[];
};

function score(grid: PointGrid, moving: P[], t: Similarity) {
  const gaps: number[] = [];
  for (const p of moving) {
    const hit = grid.nearest(applySimilarity(t, p), 0.5);
    if (hit) gaps.push(hit.distance);
  }
  gaps.sort((a, b) => a - b);
  return {
    matchedShare: gaps.length / Math.max(1, moving.length),
    medianGapMetres: gaps.length
      ? gaps[Math.floor(gaps.length / 2)]!
      : Infinity,
  };
}

function icp(
  grid: PointGrid,
  moving: P[],
  start: Similarity,
  allowRotation: boolean,
  iterations = 40,
): Similarity {
  let t = start;
  for (let it = 0; it < iterations; it++) {
    const f = it / iterations;
    const reach = f < 0.3 ? 3 : f < 0.6 ? 1.5 : 0.8;
    const to: P[] = [],
      from: P[] = [];
    for (const p of moving) {
      const hit = grid.nearest(applySimilarity(t, p), reach);
      if (hit) {
        to.push(hit.point);
        from.push(p);
      }
    }
    if (from.length < 12) return t;
    const next = fitSimilarity(to, from, allowRotation);
    const moved =
      Math.abs(next.tx - t.tx) +
      Math.abs(next.ty - t.ty) +
      Math.abs(next.scale - t.scale) * 50 +
      Math.abs(next.rotationRad - t.rotationRad) * 50;
    t = next;
    if (f > 0.6 && moved < 1e-4) break;
  }
  return t;
}

/**
 * Aligns one floor's walls onto a reference floor's walls (iterative closest point with a
 * similarity fit, many starts). Floors of one building share most of their outline and walls, so
 * the result also corrects an estimated scale. Pure; deterministic.
 */
export function alignWalls(
  reference: P[],
  moving: P[],
  options: AlignOptions = {},
): Alignment {
  const maxRot = options.maxRotationRad ?? (5 * Math.PI) / 180;
  const scales = options.scales ?? [0.8, 0.9, 1, 1.1, 1.25];
  const shifts = options.shifts ?? [-8, -4, 0, 4, 8];
  const grid = new PointGrid(reference, 1);
  // The coarse search runs on a thinned sample; the winner is refined on all samples.
  const thin = moving.filter((_, i) => i % 3 === 0);
  let best: { t: Similarity; share: number; gap: number } | null = null;
  for (const scale of scales)
    for (const tx of shifts)
      for (const ty of shifts) {
        let t = icp(grid, thin, { scale, rotationRad: 0, tx, ty }, true, 15);
        if (Math.abs(t.rotationRad) > maxRot)
          t = icp(grid, thin, { scale, rotationRad: 0, tx, ty }, false, 15);
        const s = score(grid, thin, t);
        if (
          !best ||
          s.matchedShare > best.share + 0.005 ||
          (Math.abs(s.matchedShare - best.share) <= 0.005 &&
            s.medianGapMetres < best.gap)
        )
          best = { t, share: s.matchedShare, gap: s.medianGapMetres };
      }
  let t = icp(grid, moving, best!.t, true);
  if (Math.abs(t.rotationRad) > maxRot) t = icp(grid, moving, best!.t, false);
  const s = score(grid, moving, t);
  return { transform: t, ...s };
}
