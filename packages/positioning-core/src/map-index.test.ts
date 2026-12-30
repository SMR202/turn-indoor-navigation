import { describe, expect, it } from 'vitest';
import { AreaIndex, WallIndex } from './map-index';

type Pt = { x: number; y: number };

// The filter's original full scans, kept here as the reference the indexes must match.
const cross = (a: Pt, b: Pt, c: Pt) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const properly = (a: Pt, b: Pt, c: Pt, d: Pt) =>
  cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
const inPolygon = (x: number, y: number, polygon: Pt[]) => {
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
};

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A 60 x 40 m floor: an outer box, a grid of rooms with door gaps and some slanted walls.
function floor() {
  const walls: { from: Pt; to: Pt }[] = [];
  const add = (x0: number, y0: number, x1: number, y1: number) =>
    walls.push({ from: { x: x0, y: y0 }, to: { x: x1, y: y1 } });
  add(0, 0, 60, 0);
  add(60, 0, 60, 40);
  add(60, 40, 0, 40);
  add(0, 40, 0, 0);
  for (let x = 10; x < 60; x += 10) {
    add(x, 0, x, 18);
    add(x, 22, x, 40);
  }
  for (let y = 10; y < 40; y += 10) {
    add(0, y, 4, y);
    add(6, y, 60, y);
  }
  add(12, 12, 18, 17);
  add(33.3, 3.7, 37.1, 8.9);
  const polygons: Pt[][] = [];
  for (let x = 0; x < 60; x += 10)
    for (let y = 0; y < 40; y += 10)
      polygons.push([
        { x, y },
        { x: x + 10, y },
        { x: x + 10, y: y + 10 },
        { x, y: y + 10 },
      ]);
  polygons.push([
    { x: 20, y: 18 },
    { x: 45, y: 20 },
    { x: 20, y: 22 },
  ]);
  return { walls, polygons };
}

describe('WallIndex', () => {
  const { walls } = floor();
  const index = new WallIndex(walls);
  const scan = (a: Pt, b: Pt) =>
    walls.filter((w) => properly(a, b, w.from, w.to)).length;

  it('gives the same answer as testing every wall, for steps and long lines', () => {
    const r = rng(7);
    for (let k = 0; k < 20000; k++) {
      const a = { x: r() * 70 - 5, y: r() * 50 - 5 };
      // Mostly particle-sized steps, some lines across the floor (beacon to particle).
      const len = k % 10 === 0 ? r() * 60 : r() * 1.5;
      const t = r() * 2 * Math.PI;
      const b = { x: a.x + len * Math.cos(t), y: a.y + len * Math.sin(t) };
      const n = scan(a, b);
      expect(index.count(a.x, a.y, b.x, b.y)).toBe(n);
      expect(index.crosses(a.x, a.y, b.x, b.y)).toBe(n > 0);
    }
  });

  it('treats touching an end and running along a wall as not crossing, as before', () => {
    const cases: [Pt, Pt][] = [
      [
        { x: 10, y: 5 },
        { x: 12, y: 5 },
      ],
      [
        { x: 10, y: 2 },
        { x: 10, y: 8 },
      ],
      [
        { x: 9, y: 18 },
        { x: 11, y: 18 },
      ],
      [
        { x: 9.5, y: 20 },
        { x: 10.5, y: 20 },
      ],
      [
        { x: 0, y: 0 },
        { x: 0.5, y: 0.5 },
      ],
    ];
    for (const [a, b] of cases)
      expect(index.count(a.x, a.y, b.x, b.y)).toBe(scan(a, b));
  });

  it('works with no walls and with missing coordinates', () => {
    expect(new WallIndex([]).crosses(0, 0, 5, 5)).toBe(false);
    expect(index.crosses(Number.NaN, 1, 2, 3)).toBe(false);
    expect(index.count(Number.NaN, 1, 2, 3)).toBe(0);
  });
});

describe('AreaIndex', () => {
  it('gives the same answer as testing every polygon', () => {
    const { polygons } = floor();
    const index = new AreaIndex(polygons);
    const r = rng(11);
    for (let k = 0; k < 20000; k++) {
      // Some points exactly on grid lines and corners, where rounding matters most.
      const x = k % 7 === 0 ? Math.round(r() * 70 - 5) : r() * 70 - 5;
      const y = k % 5 === 0 ? Math.round(r() * 50 - 5) : r() * 50 - 5;
      expect(index.contains(x, y)).toBe(
        polygons.some((p) => inPolygon(x, y, p)),
      );
    }
  });
});
