import type { Feature } from 'geojson';
import {
  fitTilted,
  headingToBearing,
  shortestTurnDeg,
  zoomForMetresPerPixel,
  type CameraWant,
  type FollowCamera,
  type Georeference,
  type P,
  type Scene,
  type ScenePlace,
} from '@turn/map-scene';
import type { LiveDot } from '../lib/live-dot';
import type { CameraCommand, MapUser } from './VenueMap';

/** The same contract as the SVG `VenueMap`, plus where the venue sits on Earth. */
export type Map3DProps = {
  scene: Scene;
  georef: Georeference;
  insets: { top: number; bottom: number };
  selectedPlace: ScenePlace | null;
  route: P[] | null;
  walked?: number;
  routeStart?: P | null;
  user: MapUser | null;
  command: CameraCommand | null;
  follow?: boolean;
  onSelect: (placeId: string | null) => void;
  onMapTap?: (p: P, pixelsPerMetre: number) => void;
  onCenterChange?: (p: P) => void;
  /** The person moved the map; `turned` says whether it is off its upright bearing now. */
  onGesture?: (turned?: boolean) => void;
  /** Bearing of the upright overview (degrees); the plan's own way when unset. */
  overviewBearing?: number;
  /** The system asks for less motion: no tilt, no glides, no rising rooms. */
  reduceMotion?: boolean;
  onDotTap?: () => void;
  markers?: { key: string; x: number; y: number; text: string; icon: string }[];
  liveDot?: LiveDot;
  liveVisible?: boolean;
  /** Rooms that show their floor instead of a block (the walker's room, rooms on the route). */
  openRooms?: string[];
  /** `lift`: the selected room rises; `floor`: it shows its floor, tinted (a destination). */
  selectionStyle?: 'lift' | 'floor';
  /** While following: where the camera director wants the view (course, tilt, scale). */
  followCamera?: FollowCamera | null;
  /** 2D: look straight down. */
  flat?: boolean;
};

/** Overview: tilted enough that room blocks read as volumes; following: set by the camera director. */
export const OVERVIEW_PITCH = 38;
export const FOLLOW_PITCH = 55;
export const MAX_ZOOM = 23.5;
/** While following, the dot sits this far down the visible area (more map ahead, as in car maps). */
export const FOLLOW_DOT_AT = 0.68;
/** Taps within this many pixels of the dot open "Where am I?". */
export const DOT_TAP_PX = 30;
/** Search box (pixels each side of the finger) for picking places and rooms. */
export const PICK_PX = 10;

/** The camera padding that puts the dot `FOLLOW_DOT_AT` down the visible area. */
export function followPadding(
  height: number,
  insets: { top: number; bottom: number },
  dotAt = FOLLOW_DOT_AT,
) {
  const visible = Math.max(1, height - insets.top - insets.bottom);
  const dotY = insets.top + visible * dotAt;
  // The camera centre is the middle of the padded area: make that middle the dot.
  const bottom = insets.bottom;
  return {
    top: Math.max(0, 2 * dotY - height + bottom),
    bottom,
    left: 0,
    right: 0,
  };
}

/** Layers a tap may pick from, nearest the finger first. */
export const PICK_NEAR_LAYERS = ['place-icons', 'room-labels'];
export const PICK_ROOM_LAYERS = ['selection-lift', 'blocks', 'room-fill'];

/** The best feature under a tap: a place icon, then a room label, then the room itself. */
export function pickPlace(features: Feature[]): {
  placeId: string | null;
  roomId: string | null;
} {
  const props = (f: Feature) => (f.properties ?? {}) as Record<string, string>;
  const byLayer = (id: string) =>
    features.filter(
      (f) => (f as Feature & { layer?: { id: string } }).layer?.id === id,
    );
  for (const layer of [
    'place-icons',
    'room-labels',
    'selection-lift',
    'blocks',
    'room-fill',
  ]) {
    const hit = byLayer(layer).find((f) => props(f).placeId || props(f).roomId);
    if (hit)
      return {
        placeId: props(hit).placeId || null,
        roomId: props(hit).roomId || null,
      };
  }
  // Some renderers do not report layer ids: fall back to any feature with a place.
  const any = features.find((f) => props(f).placeId);
  return any
    ? { placeId: props(any).placeId || null, roomId: props(any).roomId || null }
    : { placeId: null, roomId: null };
}

export type DotFrame = {
  x: number;
  y: number;
  sigma: number;
  heading: number | null;
  live: boolean;
  visible: boolean;
};

/** Same dot on screen: a standing walker still gets frames, which need not reach the map. */
export function sameDotFrame(a: DotFrame | null, b: DotFrame | null) {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.x === b.x &&
      a.y === b.y &&
      a.sigma === b.sigma &&
      a.heading === b.heading &&
      a.live === b.live &&
      a.visible === b.visible)
  );
}

/** Hands the dot to the map once per drawn frame (`LiveDot` already moves it by real time). */
export function followDot(dot: LiveDot, onFrame: (f: DotFrame | null) => void) {
  return dot.onStep((s) =>
    onFrame(
      s.visible
        ? {
            x: s.x,
            y: s.y,
            sigma: s.sigma,
            heading: s.headingOn ? s.heading : null,
            live: s.live,
            visible: true,
          }
        : null,
    ),
  );
}

/** What the camera director wants, in the terms of the camera rig. */
export function wantedView(
  p: Map3DProps,
  dot: { heading: number | null },
): CameraWant {
  const want = p.followCamera;
  const course = want?.courseRad ?? dot.heading;
  return {
    bearing:
      course === null || course === undefined
        ? null
        : bearingFor(course, p.georef),
    pitch: p.flat || p.reduceMotion ? 0 : (want?.pitchDeg ?? FOLLOW_PITCH),
    zoom: zoomForMetresPerPixel(want?.metresPerPixel ?? 0.045, p.georef.lat),
    top: p.insets.top,
    bottom: p.insets.bottom,
    dotAt: want?.dotAt ?? FOLLOW_DOT_AT,
  };
}

/** Where the dot sits on the screen while followed (pixels from the top). */
export const restingDotY = (height: number, w: CameraWant) =>
  w.top + Math.max(1, height - w.top - w.bottom) * w.dotAt;

const FIT_MARGIN = { x: 26, top: 18, bottom: 22 };
const ROUTE_MARGIN = { x: 48, top: 52, bottom: 44 };

export const overviewTilt = (p: Map3DProps) =>
  p.flat || p.reduceMotion ? 0 : OVERVIEW_PITCH;
const upright = (p: Map3DProps) => p.overviewBearing ?? p.georef.bearingDeg;

/** The outline of everything drawn on a floor, for fitting. */
export function floorCorners(scene: Scene): P[] {
  const b = scene.bounds;
  return [
    { x: b.minX, y: b.minY },
    { x: b.maxX, y: b.minY },
    { x: b.maxX, y: b.maxY },
    { x: b.minX, y: b.maxY },
  ];
}

export type CameraMove = {
  center?: P;
  zoom?: number;
  bearing?: number;
  pitch?: number;
  milliseconds: number;
};

/** The whole floor, upright. */
export function overview(
  p: Map3DProps,
  size: { width: number; height: number },
): CameraMove & { center: P; zoom: number; bearing: number; pitch: number } {
  const bearing = upright(p);
  const pitch = overviewTilt(p);
  const fit = fitTilted(floorCorners(p.scene), {
    ...size,
    insets: p.insets,
    margin: FIT_MARGIN,
    bearing,
    pitch,
    georef: p.georef,
    maxZoom: MAX_ZOOM - 1,
  });
  return { ...fit, bearing, pitch, milliseconds: 620 };
}

/**
 * The upright bearing turned by whole quarters until `course` points roughly up the screen. Walls
 * stay level and square: a building drawn askew has to be read again from the start.
 */
export const quarterTurn = (from: number, course: number) =>
  from + Math.round(shortestTurnDeg(from, course) / 90) * 90;

/** What a camera command means for the map as it is now: one answer for every renderer. */
export function cameraMove(
  c: CameraCommand,
  p: Map3DProps,
  size: { width: number; height: number },
  now: { zoom: number; bearing: number },
): CameraMove | null {
  const move = ((): CameraMove | null => {
    switch (c.kind) {
      case 'fit':
        return overview(p, size);
      case 'reset-bearing':
        return {
          bearing: upright(p),
          pitch: overviewTilt(p),
          milliseconds: 480,
        };
      case 'zoom':
        return {
          zoom: Math.min(MAX_ZOOM, now.zoom + c.by),
          milliseconds: 260,
        };
      case 'point':
        return {
          center: { x: c.x, y: c.y },
          zoom: c.zoom
            ? zoomForMetresPerPixel(1 / c.zoom, p.georef.lat)
            : Math.max(now.zoom, Math.min(20.6, overview(p, size).zoom + 0.75)),
          pitch: overviewTilt(p),
          milliseconds: 560,
        };
      case 'points': {
        if (!c.points.length) return null;
        const bearing =
          c.courseRad === undefined || c.courseRad === null
            ? now.bearing
            : quarterTurn(upright(p), bearingFor(c.courseRad, p.georef));
        const pitch = overviewTilt(p);
        const fit = fitTilted(c.points, {
          ...size,
          insets: p.insets,
          margin: ROUTE_MARGIN,
          bearing,
          pitch,
          georef: p.georef,
          maxZoom: Math.max(20.4, overview(p, size).zoom + 0.6),
        });
        return { ...fit, bearing, pitch, milliseconds: 680 };
      }
    }
  })();
  return move && p.reduceMotion ? { ...move, milliseconds: 0 } : move;
}

/** Off its upright bearing enough to offer the compass button. */
export const isTurned = (bearing: number, p: Map3DProps) =>
  Math.abs(shortestTurnDeg(bearing, upright(p))) > 4;

/** How long the route takes to draw itself when it is first shown (ms). */
export const ROUTE_DRAW_MS = 520;
export const easeOut = (t: number) => 1 - (1 - t) ** 3;

/** Camera bearing (degrees) for a venue heading on a georeferenced map. */
export const bearingFor = (headingRad: number, g: Georeference) =>
  headingToBearing(headingRad, g);
