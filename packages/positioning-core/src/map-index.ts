/**
 * Lookups the particle filter makes thousands of times a step: "does this short move cross a
 * wall?" and "is this point walkable?". A plain scan tests every wall and every walkable polygon
 * for every particle; these indexes only test the walls near the move and the polygons whose
 * bounding box holds the point, and give exactly the same answers.
 */
type Pt = { x: number; y: number };
type Seg = { from: Pt; to: Pt };

/** Slack added to every bounding box, so rounding at a box edge never drops a candidate. */
const EPS = 1e-6;
/** At most this many grid cells, whatever the size of the floor. */
const MAX_CELLS = 4096;

/** Same arithmetic, in the same order, as the filter's own proper-crossing test. */
function crossAt(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}
function properlyCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
) {
  const d1 = crossAt(ax, ay, bx, by, cx, cy);
  const d2 = crossAt(ax, ay, bx, by, dx, dy);
  const d3 = crossAt(cx, cy, dx, dy, ax, ay);
  const d4 = crossAt(cx, cy, dx, dy, bx, by);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

/** A uniform grid over the walls: each cell lists the walls whose bounding box touches it. */
export class WallIndex {
  readonly size: number;
  private readonly fx: Float64Array;
  private readonly fy: Float64Array;
  private readonly tx: Float64Array;
  private readonly ty: Float64Array;
  private readonly minX: number;
  private readonly minY: number;
  private readonly cell: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly cells: Int32Array[];
  private readonly seen: Uint32Array;
  private stamp = 0;

  constructor(walls: readonly Seg[]) {
    const n = walls.length;
    this.size = n;
    this.fx = new Float64Array(n);
    this.fy = new Float64Array(n);
    this.tx = new Float64Array(n);
    this.ty = new Float64Array(n);
    this.seen = new Uint32Array(n);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    walls.forEach((w, i) => {
      this.fx[i] = w.from.x;
      this.fy[i] = w.from.y;
      this.tx[i] = w.to.x;
      this.ty[i] = w.to.y;
      minX = Math.min(minX, w.from.x, w.to.x);
      minY = Math.min(minY, w.from.y, w.to.y);
      maxX = Math.max(maxX, w.from.x, w.to.x);
      maxY = Math.max(maxY, w.from.y, w.to.y);
    });
    if (n === 0 || !Number.isFinite(minX + minY + maxX + maxY)) {
      this.minX = this.minY = 0;
      this.cell = 1;
      this.cols = this.rows = 1;
      this.cells = [Int32Array.from(walls.map((_, i) => i))];
      return;
    }
    const w = Math.max(maxX - minX, EPS);
    const h = Math.max(maxY - minY, EPS);
    let cell = Math.max(1, Math.sqrt((w * h) / 1024));
    while (Math.ceil(w / cell) * Math.ceil(h / cell) > MAX_CELLS) cell *= 1.5;
    this.minX = minX;
    this.minY = minY;
    this.cell = cell;
    this.cols = Math.max(1, Math.ceil(w / cell));
    this.rows = Math.max(1, Math.ceil(h / cell));
    const lists: number[][] = Array.from(
      { length: this.cols * this.rows },
      () => [],
    );
    for (let i = 0; i < n; i++) {
      const [c0, c1, r0, r1] = this.span(
        Math.min(this.fx[i]!, this.tx[i]!),
        Math.min(this.fy[i]!, this.ty[i]!),
        Math.max(this.fx[i]!, this.tx[i]!),
        Math.max(this.fy[i]!, this.ty[i]!),
      );
      for (let r = r0; r <= r1; r++)
        for (let c = c0; c <= c1; c++) lists[r * this.cols + c]!.push(i);
    }
    this.cells = lists.map((l) => Int32Array.from(l));
  }

  /** The grid cells a box covers (with slack), clamped to the grid. */
  private span(x0: number, y0: number, x1: number, y1: number) {
    const clamp = (v: number, hi: number) =>
      Math.min(hi, Math.max(0, Math.floor(v)));
    return [
      clamp((x0 - EPS - this.minX) / this.cell, this.cols - 1),
      clamp((x1 + EPS - this.minX) / this.cell, this.cols - 1),
      clamp((y0 - EPS - this.minY) / this.cell, this.rows - 1),
      clamp((y1 + EPS - this.minY) / this.cell, this.rows - 1),
    ] as const;
  }

  /**
   * Calls `hit` for each wall the segment a→b properly crosses (the same test as before: touching
   * at an end or running along a wall is not a crossing). Stops early when `hit` returns true.
   */
  private each(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    hit: () => boolean,
  ) {
    const n = this.size;
    if (n === 0) return;
    const [c0, c1, r0, r1] = this.span(
      Math.min(ax, bx),
      Math.min(ay, by),
      Math.max(ax, bx),
      Math.max(ay, by),
    );
    // A long segment (a beacon to a far particle) covers much of the grid: a plain scan is cheaper.
    // So is a segment with a missing coordinate, which has no cells at all.
    const covered = (c1 - c0 + 1) * (r1 - r0 + 1);
    if (!(covered * 2 < n)) {
      for (let i = 0; i < n; i++)
        if (
          properlyCross(
            ax,
            ay,
            bx,
            by,
            this.fx[i]!,
            this.fy[i]!,
            this.tx[i]!,
            this.ty[i]!,
          ) &&
          hit()
        )
          return;
      return;
    }
    if (++this.stamp === 0xffffffff) {
      this.seen.fill(0);
      this.stamp = 1;
    }
    const stamp = this.stamp;
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) {
        const list = this.cells[r * this.cols + c]!;
        for (let k = 0; k < list.length; k++) {
          const i = list[k]!;
          if (this.seen[i] === stamp) continue;
          this.seen[i] = stamp;
          if (
            properlyCross(
              ax,
              ay,
              bx,
              by,
              this.fx[i]!,
              this.fy[i]!,
              this.tx[i]!,
              this.ty[i]!,
            ) &&
            hit()
          )
            return;
        }
      }
  }

  /** Whether a→b properly crosses any wall. */
  crosses(ax: number, ay: number, bx: number, by: number) {
    let found = false;
    this.each(ax, ay, bx, by, () => (found = true));
    return found;
  }

  /** How many walls a→b properly crosses. */
  count(ax: number, ay: number, bx: number, by: number) {
    let walls = 0;
    this.each(ax, ay, bx, by, () => {
      walls++;
      return false;
    });
    return walls;
  }
}

/** Even-odd test, the same arithmetic as the filter's own. */
function inPolygon(x: number, y: number, polygon: readonly Pt[]) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i]!,
      pj = polygon[j]!;
    if (
      pi.y > y !== pj.y > y &&
      x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x
    )
      inside = !inside;
  }
  return inside;
}

/**
 * Walkable polygons with their bounding boxes. A point outside a polygon's box can never be inside
 * it (to its left the edges crossing its row come in pairs; to its right, above or below there are
 * none), so the box check skips the polygon without changing the answer.
 */
export class AreaIndex {
  private readonly polygons: readonly (readonly Pt[])[];
  private readonly boxes: Float64Array;
  constructor(polygons: readonly (readonly Pt[])[]) {
    this.polygons = polygons;
    this.boxes = new Float64Array(polygons.length * 4);
    polygons.forEach((p, i) => {
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (const q of p) {
        x0 = Math.min(x0, q.x);
        y0 = Math.min(y0, q.y);
        x1 = Math.max(x1, q.x);
        y1 = Math.max(y1, q.y);
      }
      // A polygon with an unusable coordinate keeps an unbounded box: always tested in full.
      const ok = Number.isFinite(x0 + y0 + x1 + y1);
      this.boxes[i * 4] = ok ? x0 - EPS : -Infinity;
      this.boxes[i * 4 + 1] = ok ? y0 - EPS : -Infinity;
      this.boxes[i * 4 + 2] = ok ? x1 + EPS : Infinity;
      this.boxes[i * 4 + 3] = ok ? y1 + EPS : Infinity;
    });
  }
  contains(x: number, y: number) {
    const b = this.boxes;
    for (let i = 0; i < this.polygons.length; i++) {
      if (
        x < b[i * 4]! ||
        y < b[i * 4 + 1]! ||
        x > b[i * 4 + 2]! ||
        y > b[i * 4 + 3]!
      )
        continue;
      if (inPolygon(x, y, this.polygons[i]!)) return true;
    }
    return false;
  }
}
