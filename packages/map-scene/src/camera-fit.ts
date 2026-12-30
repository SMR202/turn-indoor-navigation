import {
  headingToBearing,
  zoomForMetresPerPixel,
  type Georeference,
} from './geo';
import type { P } from './scene';

const RAD = Math.PI / 180;
/** MapLibre's camera stands 1.5 screen heights from what it looks at (36.87 degree view). */
const CAMERA_HEIGHTS = 1.5;

export type FitView = {
  /** Size of the whole map (pixels) and what covers it. */
  width: number;
  height: number;
  insets: { top: number; bottom: number };
  /** Free space kept around the points (pixels). */
  margin: { x: number; top: number; bottom: number };
  bearing: number;
  pitch: number;
  georef: Georeference;
  maxZoom?: number;
};
export type FitCamera = { center: P; zoom: number; metresPerPixel: number };

/**
 * The closest camera that shows every point, for a tilted and turned map. Works on the points
 * themselves rather than on a north-up box around them, so a building drawn at an angle still
 * fills the screen, and it is the same sum on every renderer.
 */
export function fitTilted(points: P[], view: FitView): FitCamera {
  // Venue axes on the screen: `right` and `ahead` (up the screen) for this bearing.
  const up = (view.georef.bearingDeg + 90 - view.bearing) * RAD;
  const ahead = { x: Math.cos(up), y: Math.sin(up) };
  const right = { x: ahead.y, y: -ahead.x };
  const flat = points.map((p) => ({
    r: p.x * right.x + p.y * right.y,
    a: p.x * ahead.x + p.y * ahead.y,
  }));
  const availW = Math.max(60, view.width - 2 * view.margin.x);
  const availH = Math.max(
    60,
    view.height -
      view.insets.top -
      view.insets.bottom -
      view.margin.top -
      view.margin.bottom,
  );
  const D = CAMERA_HEIGHTS * view.height;
  const sin = Math.sin(view.pitch * RAD);
  const cos = Math.cos(view.pitch * RAD);
  const mid = (v: number[]) => (Math.min(...v) + Math.max(...v)) / 2;
  const middle = { r: mid(flat.map((p) => p.r)), a: mid(flat.map((p) => p.a)) };
  /** Screen box of the points at `mpp`, looking at `c` (pixels, y up). */
  const box = (mpp: number, c: { r: number; a: number }) => {
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    for (const p of flat) {
      const x = (p.r - c.r) / mpp;
      const y = (p.a - c.a) / mpp;
      const k = D / Math.max(D * 0.2, D + y * sin);
      minX = Math.min(minX, x * k);
      maxX = Math.max(maxX, x * k);
      minY = Math.min(minY, y * cos * k);
      maxY = Math.max(maxY, y * cos * k);
    }
    return { minX, maxX, minY, maxY };
  };
  const shiftY = (view.margin.bottom - view.margin.top) / 2;
  const centred = (mpp: number) => {
    let c = middle;
    for (let i = 0; i < 5; i++) {
      const b = box(mpp, c);
      c = {
        r: c.r + ((b.minX + b.maxX) / 2) * mpp,
        a: c.a + (((b.minY + b.maxY) / 2 - shiftY) * mpp) / Math.max(0.3, cos),
      };
    }
    return { c, b: box(mpp, c) };
  };
  let lo = 0.002;
  let hi = 5;
  for (let i = 0; i < 32; i++) {
    const m = Math.sqrt(lo * hi);
    const { b } = centred(m);
    if (b.maxX - b.minX <= availW && b.maxY - b.minY <= availH) hi = m;
    else lo = m;
  }
  let mpp = hi;
  let zoom = zoomForMetresPerPixel(mpp, view.georef.lat);
  if (view.maxZoom !== undefined && zoom > view.maxZoom) {
    mpp *= 2 ** (zoom - view.maxZoom);
    zoom = view.maxZoom;
  }
  const { c } = centred(mpp);
  return {
    center: {
      x: c.r * right.x + c.a * ahead.x,
      y: c.r * right.y + c.a * ahead.y,
    },
    zoom,
    metresPerPixel: mpp,
  };
}

/**
 * Which way up to show a building: the plan's own way, unless a quarter turn makes it clearly
 * larger on this screen (a long mall on a phone held upright). When turned, the entrance is put at
 * the bottom, where the person stands, so "ahead" on the map is ahead of them.
 */
export function overviewBearing(
  points: P[],
  entrance: P | null,
  view: Omit<FitView, 'bearing'>,
): number {
  const g = view.georef;
  const plan = headingToBearing(Math.PI / 2, g);
  const zoom = (bearing: number) =>
    fitTilted(points, { ...view, bearing }).zoom;
  const turned = headingToBearing(0, g);
  // A third of a zoom level is about 25% larger.
  if (zoom(turned) - zoom(plan) < 0.32) return plan;
  const cx =
    (Math.min(...points.map((p) => p.x)) +
      Math.max(...points.map((p) => p.x))) /
    2;
  // Venue +x points up the screen when the entrance is on the left of the plan.
  return !entrance || entrance.x <= cx ? turned : headingToBearing(Math.PI, g);
}
