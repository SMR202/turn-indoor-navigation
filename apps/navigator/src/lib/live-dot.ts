import {
  Easing,
  makeMutable,
  ReduceMotion,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import {
  pointAlong,
  projectOnPolyline,
  stepSpring,
  type Spring,
} from '@turn/map-scene';
import { DisplayPose, type DisplayMap } from '@turn/positioning-runtime';

type P = { x: number; y: number };
const TICK = 0.1;
/** The direction beam settles in about a third of a second: quick, but no compass shiver. */
const HEADING_OMEGA = 11;
type Glide = {
  points: P[];
  from: number;
  to: number;
  along: number;
  at: number;
  seconds: number;
};
// The glide is position feedback, not decoration: keep it with the system's reduce-motion setting.
const KEEP = ReduceMotion.Never;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** Animated values the map reads on the UI thread; React never re-renders for them. */
export type LiveDotValues = {
  x: SharedValue<number>;
  y: SharedValue<number>;
  /** Venue heading (rad, unwrapped so rotations take the short way). */
  heading: SharedValue<number>;
  /** 1 while the heading is known, fading to 0 when not. */
  headingOn: SharedValue<number>;
  sigma: SharedValue<number>;
  /** Fades the dot in and out. */
  visible: SharedValue<number>;
  /** 1 while tracking, 0 while starting (drawn grey). */
  live: SharedValue<number>;
};

/**
 * Where the dot rests, as plain numbers: the map also hands these to React so a redraw on the
 * phone can never put the dot back somewhere it was earlier.
 */
export type DotSnapshot = {
  x: number;
  y: number;
  sigma: number;
  heading: number;
  headingOn: boolean;
  live: boolean;
  visible: boolean;
  /** This step is a jump to a corrected position: do not glide to it. */
  jump: boolean;
  /** The position is too unsure to trust (drawn grey; the app offers to set it). */
  lost: boolean;
};

/** Uncertainty (metres) from which the position counts as lost. */
export const LOST_SIGMA_METRES = 10;

/**
 * Drives the live blue dot. The display pose (route snapping, moves through doors, standing hold,
 * the walker's own pace) advances once per drawn frame by the real time that passed, and the map
 * draws exactly that: nothing is interpolated twice and a late frame never bunches the motion up.
 * Maps that animate on the UI thread, and screens, get the coarser steps they need.
 */
export class LiveDot {
  readonly values: LiveDotValues = {
    x: makeMutable(0),
    y: makeMutable(0),
    heading: makeMutable(0),
    headingOn: makeMutable(0),
    sigma: makeMutable(2),
    visible: makeMutable(0),
    live: makeMutable(0),
  };
  private display = new DisplayPose();
  private frame: number | null = null;
  private lastFrame = 0;
  private sinceTick = 0;
  private readHeading: () => number | null = () => null;
  private turn: Spring = { value: 0, velocity: 0 };
  private drawnSigma = 2;
  private glide: Glide | null = null;
  /** A jump seen by a frame, kept for the slower listeners. */
  private jumpedMetres: number | null = null;
  private shown: P | null = null;
  private lastSteps = -1;
  private ticks = 0;
  private unwrapped = 0;
  private headingKnown = false;
  private listeners = new Set<(p: P | null) => void>();
  private emitted: P | null = null;
  private sigma = 2;
  private tracking = false;
  private lost = false;
  private jumpNow = false;
  private jumpListeners = new Set<(metres: number) => void>();
  private watchers = new Set<(s: DotSnapshot) => void>();
  private tickers = new Set<(s: DotSnapshot) => void>();
  private watched: DotSnapshot | null = null;

  setMap(map: DisplayMap | null) {
    this.display.setMap(map);
  }
  setRoute(route: P[] | null) {
    this.display.setRoute(route);
  }
  /** A filter estimate: `steps` tells walking updates apart, `fix` jumps (tap, QR, floor change). */
  update(p: P & { sigma: number }, steps: number, fix: boolean) {
    this.glide = null;
    const walked = steps !== this.lastSteps;
    this.lastSteps = steps;
    this.display.update(p, performance.now() / 1000, walked, fix);
    this.sigma = p.sigma;
    this.values.sigma.value = withTiming(p.sigma, { duration: 600 });
    const lost = p.sigma >= LOST_SIGMA_METRES;
    if (lost !== this.lost) {
      this.lost = lost;
      this.showLive();
      this.notify(true);
    }
  }
  private showLive() {
    this.values.live.value = withTiming(this.tracking && !this.lost ? 1 : 0, {
      duration: 300,
    });
  }
  setTracking(tracking: boolean) {
    this.tracking = tracking;
    this.showLive();
    this.notify(true);
  }
  /** A large correction was shown as a jump (metres moved); returns the unsubscribe function. */
  onJump = (listener: (metres: number) => void) => {
    this.jumpListeners.add(listener);
    return () => {
      this.jumpListeners.delete(listener);
    };
  };
  /** Starts animating; `heading` is read every frame (venue rad or null while unknown). */
  run(heading: () => number | null) {
    this.readHeading = heading;
    if (this.frame !== null) return;
    this.lastFrame = performance.now();
    this.sinceTick = 0;
    this.frame = requestAnimationFrame(this.loop);
  }
  /**
   * Walks the dot along a line in a set time, eased at both ends: "Next step" shows the way to the
   * next turn instead of dropping the dot there. A new glide starts from where the dot is.
   */
  glideAlong(points: P[], to: number, seconds: number) {
    if (points.length < 2) return;
    const near = this.glide?.along ?? to;
    const from =
      this.shown && this.glide?.points === points
        ? near
        : this.shown
          ? projectOnPolyline(points, this.shown).along
          : to;
    const start = pointAlong(points, from);
    if (
      !this.shown ||
      Math.hypot(start.x - this.shown.x, start.y - this.shown.y) > 1.5
    ) {
      // Another floor or another route: begin at its start.
      this.glide = { points, from: to, to, along: to, at: 0, seconds: 0 };
      return;
    }
    this.glide = {
      points,
      from,
      to,
      along: from,
      at: 0,
      seconds: Math.abs(to - from) < 0.05 ? 0 : seconds,
    };
  }
  stop() {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.glide = null;
    this.jumpedMetres = null;
    this.values.visible.value = withTiming(0, { duration: 250 });
    this.shown = null;
    this.ticked = null;
    this.lastSteps = -1;
    this.emitted = null;
    this.lost = false;
    this.display.reset();
    for (const l of this.listeners) l(null);
    for (const t of this.tickers) t(this.snapshot());
    this.notify(true);
  }
  snapshot(): DotSnapshot {
    return {
      x: this.shown?.x ?? 0,
      y: this.shown?.y ?? 0,
      sigma: this.drawnSigma,
      heading: this.turn.value,
      headingOn: this.headingKnown,
      live: this.tracking && !this.lost,
      visible: this.shown !== null,
      jump: this.jumpNow,
      lost: this.lost,
    };
  }
  /** Resting state for the map (a few times a second at most, only on visible change). */
  watch = (listener: (s: DotSnapshot) => void) => {
    this.watchers.add(listener);
    listener(this.snapshot());
    return () => {
      this.watchers.delete(listener);
    };
  };
  private notify(force: boolean) {
    const n = this.snapshot();
    const o = this.watched;
    const changed =
      !o ||
      n.visible !== o.visible ||
      n.live !== o.live ||
      n.lost !== o.lost ||
      n.headingOn !== o.headingOn ||
      Math.hypot(n.x - o.x, n.y - o.y) >= 0.03 ||
      Math.abs(n.sigma - o.sigma) >= 0.1 ||
      Math.abs(n.heading - o.heading) >= 0.05;
    if (!changed || (!force && this.ticks % 2 !== 0)) return;
    this.watched = n;
    for (const w of this.watchers) w(n);
  }
  /** Every drawn frame, for maps that draw the dot themselves. */
  onStep = (listener: (s: DotSnapshot) => void) => {
    this.tickers.add(listener);
    listener(this.snapshot());
    return () => {
      this.tickers.delete(listener);
    };
  };
  current() {
    return this.shown;
  }
  /** Coarse position (about 3 Hz) for screens; returns the unsubscribe function. */
  subscribe(listener: (p: P | null) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private loop = () => {
    const now = performance.now();
    // After a pause (the app was in the background) the dot carries on, it does not catch up.
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    this.advance(dt);
    this.frame = requestAnimationFrame(this.loop);
  };
  /** One drawn frame. */
  private advance(dt: number) {
    const g = this.glide;
    let p: P | null;
    if (g) {
      g.at += dt;
      const t = g.seconds > 0 ? Math.min(1, g.at / g.seconds) : 1;
      g.along =
        g.from + (g.to - g.from) * (t * t * t * (t * (6 * t - 15) + 10));
      const q = pointAlong(g.points, g.along);
      p = { x: q.x, y: q.y };
    } else p = this.display.step(dt);
    const jump = this.display.takeJump();
    this.jumpNow = jump !== null;
    if (jump) this.jumpedMetres = jump.metres;
    const first = this.shown === null;
    if (p) this.shown = { x: p.x, y: p.y };
    const heading = this.readHeading();
    if (heading !== null) {
      this.unwrapped += wrap(heading - this.unwrapped);
      // The first direction, and one after a jump, is shown as it is.
      this.turn =
        first || !this.headingKnown || this.jumpNow
          ? { value: this.unwrapped, velocity: 0 }
          : stepSpring(this.turn, this.unwrapped, HEADING_OMEGA, dt);
    }
    this.drawnSigma +=
      (this.sigma - this.drawnSigma) * (1 - Math.exp(-dt / 0.35));
    if (Math.abs(this.sigma - this.drawnSigma) < 0.005)
      this.drawnSigma = this.sigma;
    if ((heading !== null) !== this.headingKnown) {
      this.headingKnown = heading !== null;
      this.values.headingOn.value = withTiming(this.headingKnown ? 1 : 0, {
        duration: 400,
      });
    }
    if (this.tickers.size) {
      const snap = this.snapshot();
      for (const t of this.tickers) t(snap);
    }
    this.sinceTick += dt;
    if (this.sinceTick >= TICK || first || this.jumpNow) {
      this.sinceTick = 0;
      this.tick();
    }
  }
  private ticked: P | null = null;
  /** About ten times a second: UI-thread values, resting state and screens. */
  private tick() {
    const p = this.shown;
    const v = this.values;
    const jumped = this.jumpedMetres;
    this.jumpedMetres = null;
    if (p) {
      if (!this.ticked) {
        v.x.value = p.x;
        v.y.value = p.y;
        v.visible.value = withTiming(1, { duration: 300 });
      } else if (jumped !== null) {
        // A corrected position: reappear there instead of sliding through walls.
        v.visible.value = 0;
        v.x.value = p.x;
        v.y.value = p.y;
        v.visible.value = withTiming(1, { duration: 350 });
      } else if (p.x !== this.ticked.x || p.y !== this.ticked.y) {
        const cfg = {
          duration: TICK * 1000 + 20,
          easing: Easing.linear,
          reduceMotion: KEEP,
        };
        v.x.value = withTiming(p.x, cfg);
        v.y.value = withTiming(p.y, cfg);
      }
      this.ticked = p;
    }
    if (jumped !== null) for (const l of this.jumpListeners) l(jumped);
    if (this.headingKnown)
      v.heading.value = withTiming(this.turn.value, {
        duration: TICK * 1000 + 50,
        easing: Easing.linear,
        reduceMotion: KEEP,
      });
    this.notify(!this.watched?.visible && p !== null);
    // Screens hear about real moves only, so a standing walker causes no re-renders.
    const e = this.emitted;
    if (
      ++this.ticks % 3 === 0 &&
      p &&
      (!e || Math.hypot(p.x - e.x, p.y - e.y) >= 0.1)
    ) {
      this.emitted = p;
      for (const l of this.listeners) l(p);
    }
  }
}
