import { describe, expect, it } from 'vitest';
import { lightMap } from '@turn/design';
import { demoCentre } from '@turn/venue-model';
import { fitTilted, overviewBearing, type FitView } from './camera-fit';
import {
  CameraRig,
  gestureLeaves,
  MAX_TURN_RATE,
  samePose,
  type CameraPose,
  type CameraWant,
} from './camera-rig';
import { NEUTRAL_GEOREFERENCE } from './geo';
import { RoomMotion } from './room-motion';
import { drawnAlong } from './route';
import { buildScene, type P } from './scene';
import { stepAngleSpring, stepSpring, type Spring } from './spring';

const run = (from: Spring, target: number, omega: number, fps: number) => {
  const out: Spring[] = [];
  let s = from;
  for (let i = 0; i < fps; i++) {
    s = stepSpring(s, target, omega, 1 / fps);
    out.push(s);
  }
  return out;
};

describe('springs', () => {
  it('move the same at 30 and 120 frames a second, without overshoot', () => {
    const slow = run({ value: 0, velocity: 0 }, 10, 6, 30);
    const fast = run({ value: 0, velocity: 0 }, 10, 6, 120);
    expect(slow.at(-1)!.value).toBeCloseTo(fast.at(-1)!.value, 6);
    expect(Math.max(...fast.map((s) => s.value))).toBeLessThanOrEqual(10);
  });
  it('carry their speed into a new target', () => {
    const half = run({ value: 0, velocity: 0 }, 10, 6, 120)[12]!;
    const next = stepSpring(half, 20, 6, 1 / 120);
    expect(next.velocity).toBeGreaterThan(half.velocity * 0.9);
  });
  it('turn the short way round and never faster than the limit', () => {
    let s: Spring = { value: 350, velocity: 0 };
    s = stepAngleSpring(s, 10, 4, 1 / 60);
    expect(s.velocity).toBeGreaterThan(0);
    let a: Spring = { value: 0, velocity: 0 };
    for (let i = 0; i < 240; i++) {
      const n = stepAngleSpring(a, 170, 6, 1 / 60, 95);
      expect(Math.abs(n.value - a.value) * 60).toBeLessThanOrEqual(95.01);
      a = n;
    }
    expect(a.value).toBeCloseTo(170, 0);
  });
});

const want: CameraWant = {
  bearing: 0,
  pitch: 50,
  zoom: 20,
  top: 100,
  bottom: 200,
  dotAt: 0.7,
};
const far: CameraPose = { ...want, bearing: 170, zoom: 17, x: 40, y: 0 };

describe('camera rig', () => {
  it('takes over from where the map is, without a cut', () => {
    const rig = new CameraRig();
    rig.engage(far);
    let last = far;
    let biggest = 0;
    for (let i = 0; i < 180; i++) {
      const p = rig.step(1 / 60, { x: 0, y: 0 }, want);
      biggest = Math.max(biggest, Math.hypot(p.x - last.x, p.y - last.y));
      expect(Math.abs(p.bearing - last.bearing) * 60).toBeLessThanOrEqual(
        MAX_TURN_RATE + 0.01,
      );
      last = p;
    }
    // 40 m away: a cut would be 40 m in one frame.
    expect(biggest).toBeLessThan(2);
    expect(Math.hypot(last.x, last.y)).toBeLessThan(0.05);
    expect(last.zoom).toBeCloseTo(20, 2);
  });
  it('keeps a walking dot at its place on the screen', () => {
    const rig = new CameraRig();
    rig.engage({ ...far, x: 0, bearing: 0, zoom: 20 });
    for (let i = 0; i < 120; i++) {
      const dot = { x: (i / 60) * 1.4, y: 0 };
      const p = rig.step(1 / 60, dot, want);
      expect(Math.abs(p.x - dot.x)).toBeLessThan(0.001);
    }
  });
  it('glides over when the dot is moved instead of walked', () => {
    const rig = new CameraRig();
    rig.engage({ ...far, x: 0, bearing: 0, zoom: 20 });
    const before = rig.step(1 / 60, { x: 0, y: 0 }, want);
    const after = rig.step(1 / 60, { x: 12, y: 0 }, want);
    expect(after.x - before.x).toBeLessThan(1);
  });
  it('keeps the zoom a person chose until following ends', () => {
    const rig = new CameraRig();
    const dot = { x: 0, y: 0 };
    rig.engage({ ...far, x: 0, bearing: 0, zoom: 20 });
    rig.step(1 / 60, dot, want);
    rig.nudgeZoom(1);
    let p = rig.step(1 / 60, dot, want);
    for (let i = 0; i < 180; i++) p = rig.step(1 / 60, dot, want);
    expect(p.zoom).toBeCloseTo(21, 2);
    rig.release();
    rig.engage(p);
    for (let i = 0; i < 180; i++) p = rig.step(1 / 60, dot, want);
    expect(p.zoom).toBeCloseTo(20, 2);
  });
  it('knows a pinch from a drag, and an unchanged picture', () => {
    expect(gestureLeaves(20)).toBe(false);
    expect(gestureLeaves(120)).toBe(true);
    expect(samePose(far, { ...far })).toBe(true);
    expect(samePose(far, { ...far, x: 40.1 })).toBe(false);
    expect(samePose(null, far)).toBe(false);
  });
});

const box = (w: number, h: number): P[] => [
  { x: 0, y: 0 },
  { x: w, y: 0 },
  { x: w, y: h },
  { x: 0, y: h },
];
const phone: Omit<FitView, 'bearing'> = {
  width: 390,
  height: 844,
  insets: { top: 110, bottom: 150 },
  margin: { x: 16, top: 12, bottom: 12 },
  pitch: 40,
  georef: NEUTRAL_GEOREFERENCE,
};

describe('overview', () => {
  it('turns a long building upright on a phone, entrance at the bottom', () => {
    const long = box(90, 24);
    const left = overviewBearing(long, { x: 1, y: 12 }, phone);
    const right = overviewBearing(long, { x: 89, y: 12 }, phone);
    expect(Math.abs(Math.abs(left - right) - 180)).toBeLessThan(1e-6);
    const plan = overviewBearing(box(24, 40), null, phone);
    expect(Math.abs(Math.cos(((left - plan) * Math.PI) / 180))).toBeLessThan(
      1e-6,
    );
  });
  it('is larger when turned, and larger with less covered', () => {
    const long = box(90, 24);
    const bearing = overviewBearing(long, null, phone);
    const turned = fitTilted(long, { ...phone, bearing });
    expect(turned.zoom).toBeGreaterThan(
      fitTilted(long, { ...phone, bearing: bearing - 90 }).zoom,
    );
    expect(
      fitTilted(long, {
        ...phone,
        bearing,
        insets: { top: 60, bottom: 60 },
      }).zoom,
    ).toBeGreaterThan(turned.zoom);
    expect(fitTilted(long, { ...phone, bearing, maxZoom: 15 }).zoom).toBe(15);
  });
});

describe('route and rooms', () => {
  const line = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
  ];
  it('uses up the route under the dot', () => {
    expect(drawnAlong(line, { x: 4, y: 0.3 }, 3)).toBeCloseTo(4);
    expect(drawnAlong(line, { x: 10.2, y: 5 }, 12)).toBeCloseTo(15);
  });
  it('never jumps to a later stretch that passes close by', () => {
    const back = [...line, { x: 0, y: 10 }, { x: 0, y: 1 }];
    expect(drawnAlong(back, { x: 0, y: 0.6 }, 0.5)).toBeLessThan(7);
  });
  it('raises a picked room and rests, at once when motion is reduced', () => {
    const scene = buildScene(demoCentre, 'ground', lightMap);
    const room = scene.rooms.find((r) => r.block)!;
    const m = new RoomMotion(scene);
    m.aim({ open: [], selected: room.id, style: 'lift' });
    expect(m.step(1 / 60)).toBe(true);
    let frames = 1;
    while (m.step(1 / 60) && frames < 200) frames++;
    expect(frames).toBeGreaterThan(10);
    expect(frames).toBeLessThan(90);
    const still = new RoomMotion(scene);
    still.aim({ open: [], selected: room.id, style: 'lift' }, true);
    expect(still.step(1 / 60)).toBe(false);
    expect(still.selection(NEUTRAL_GEOREFERENCE)).toEqual(
      m.selection(NEUTRAL_GEOREFERENCE),
    );
  });
});
