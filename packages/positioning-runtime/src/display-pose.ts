import {
  buildWalkGraph,
  crossesWalls,
  pathLength,
  walkingPath,
  type Wall,
  type WalkGraph,
} from '@turn/positioning-core';
import type { P } from './assist-helpers';

export type DisplayOptions = {
  /** Snap to the route when within this distance (metres) and nothing solid is in between. */
  snapMetres: number;
  /** Largest animated speed (m/s); bigger jumps are teleports only after an explicit fix. */
  maxSpeed: number;
  /** How quickly the dot changes speed (seconds): below this it reads as sliding, above as a lurch. */
  tau: number;
  /** While walking the dot runs this far behind the estimate (seconds), so it never has to stop. */
  followSeconds: number;
  /** Treat the user as standing after this many seconds without walking. */
  standStillSeconds: number;
  /** While standing, ignore estimate moves smaller than this (metres). */
  standDeadband: number;
  /** On the route, ignore backward moves shorter than this (metres): people rarely walk back. */
  routeBacktrack: number;
  /** A walking path longer than this is a relocalisation: show it as a jump, not a walk. */
  teleportMetres: number;
  /** While standing, the dead band also grows with the estimate's uncertainty (× sigma). */
  standSigmaFactor: number;
  /**
   * A move of more than this (metres) that no step explains is shown only once a second estimate
   * agrees with it (within `confirmMetres`, within `confirmSeconds`): one noisy radio update cannot
   * throw the dot across the room and back.
   */
  confirmJumpMetres: number;
  confirmMetres: number;
  confirmSeconds: number;
  /**
   * A correction longer than this (metres) that no step explains is not animated as a walk: the
   * dot disappears and reappears at the new place (Plan 005 §4.2), and `takeJump` reports it so
   * the app can say "Position updated".
   */
  fadeJumpMetres: number;
};
export const DEFAULT_DISPLAY: DisplayOptions = {
  snapMetres: 2,
  maxSpeed: 2.5,
  tau: 0.18,
  followSeconds: 0.55,
  standStillSeconds: 3,
  standDeadband: 0.6,
  routeBacktrack: 1.2,
  teleportMetres: 25,
  standSigmaFactor: 0.6,
  confirmJumpMetres: 2,
  confirmMetres: 2,
  confirmSeconds: 8,
  fadeJumpMetres: 6,
};

/** Walls and walk graph of the floor being shown (the same shape as the fusion map). */
export type DisplayMap = {
  walls: Wall[];
  graph?: {
    nodes: (P & { id: string })[];
    edges: { from: string; to: string }[];
  };
};

type RoutePoint = { point: P; s: number; dist: number };

/** Closest point on a polyline and its arc length from the start. */
function projectOnRoute(route: P[], p: P): RoutePoint {
  let best: RoutePoint = { point: route[0]!, s: 0, dist: Infinity };
  let s = 0;
  for (let i = 0; i + 1 < route.length; i++) {
    const a = route[i]!,
      b = route[i + 1]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const t =
      len === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) /
                (len * len),
            ),
          );
    const point = { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) };
    const dist = Math.hypot(p.x - point.x, p.y - point.y);
    if (dist < best.dist) best = { point, s: s + t * len, dist };
    s += len;
  }
  return best;
}
/** The part of a polyline between arc lengths s0 and s1 (either direction). */
function routeSlice(route: P[], s0: number, s1: number): P[] {
  const at = (target: number) => {
    let s = 0;
    for (let i = 0; i + 1 < route.length; i++) {
      const a = route[i]!,
        b = route[i + 1]!;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (s + len >= target || i + 2 === route.length) {
        const t = len === 0 ? 0 : Math.max(0, Math.min(1, (target - s) / len));
        return { i, p: { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) } };
      }
      s += len;
    }
    return { i: 0, p: route[0]! };
  };
  const lo = at(Math.min(s0, s1)),
    hi = at(Math.max(s0, s1));
  const forward = [lo.p, ...route.slice(lo.i + 1, hi.i + 1), hi.p];
  return s0 <= s1 ? forward : forward.reverse();
}

/**
 * What the blue dot shows, separate from what the filter believes (Plan 002 A3, ADR-0011). Like
 * maps apps: snap to the route when close, glide along it, and never draw a walk through a wall -
 * moves between rooms follow the walk graph through doors. Standing users do not wander.
 */
export class DisplayPose {
  private shown: P | null = null;
  /** Polyline still to animate, starting at the shown point. */
  private path: P[] = [];
  private lastWalkAt = -Infinity;
  /** Speed of the dot now, and the walker's own pace learned from the estimates (m/s). */
  private speed = 0;
  private pace = 0;
  private paceAt: number | null = null;
  /** Seconds of drawing since the last step; the walk is over when they add up. */
  private sinceStep = Infinity;
  private route: P[] | null = null;
  /** Arc length along the route of the shown point while it is snapped, else null. */
  private routeS: number | null = null;
  private walls: Wall[] = [];
  private graph: WalkGraph | null = null;
  constructor(private readonly opts: DisplayOptions = DEFAULT_DISPLAY) {}

  setRoute(route: P[] | null) {
    this.route = route && route.length > 1 ? route : null;
    this.routeS = null;
  }
  /** Walls and walk graph of the floor shown; null removes map awareness. */
  setMap(map: DisplayMap | null) {
    this.walls = map?.walls ?? [];
    this.graph = map?.graph
      ? buildWalkGraph(map.graph.nodes, map.graph.edges)
      : null;
  }
  /** A large unexplained move waiting for a second estimate to confirm it. */
  private candidate: { p: P; at: number } | null = null;
  private jumped: { metres: number } | null = null;
  /** The last large correction shown as a jump, once. */
  takeJump() {
    const j = this.jumped;
    this.jumped = null;
    return j;
  }
  /**
   * Feed a new filter estimate (with its uncertainty `sigma` in metres, when known). `walked` is
   * true when this update came from a step.
   */
  update(
    est: P & { sigma?: number },
    now: number,
    walked: boolean,
    fix = false,
  ) {
    if (walked) {
      this.lastWalkAt = now;
      this.sinceStep = 0;
    }
    let target = est;
    let targetS: number | null = null;
    if (this.route) {
      const on = projectOnRoute(this.route, est);
      if (
        on.dist <= this.opts.snapMetres &&
        !crossesWalls(est, on.point, this.walls)
      ) {
        target = on.point;
        targetS = on.s;
      }
    }
    const standing = now - this.lastWalkAt > this.opts.standStillSeconds;
    if (this.shown && !fix) {
      const jump = Math.hypot(target.x - this.shown.x, target.y - this.shown.y);
      // Standing: only a larger, evidence-backed move is allowed through; the less certain the
      // estimate, the larger (the accuracy circle grows instead of the dot wandering).
      const deadband = Math.max(
        this.opts.standDeadband,
        this.opts.standSigmaFactor * (est.sigma ?? 0),
      );
      if (standing && jump < deadband) return;
      // A big move no step explains waits for a second, agreeing estimate.
      if (!walked && jump > this.opts.confirmJumpMetres) {
        const c = this.candidate;
        const agrees =
          c &&
          now - c.at <= this.opts.confirmSeconds &&
          Math.hypot(target.x - c.p.x, target.y - c.p.y) <=
            this.opts.confirmMetres;
        if (!agrees) {
          this.candidate = { p: { ...target }, at: now };
          return;
        }
      }
      this.candidate = null;
      // Following the route: small backward wobbles are filter noise, not the walker turning back.
      if (
        targetS !== null &&
        this.routeS !== null &&
        targetS < this.routeS &&
        this.routeS - targetS < this.opts.routeBacktrack
      )
        return;
    }
    this.pendingS = targetS;
    const jumpTo = (metres: number) => {
      if (this.shown && metres > this.opts.fadeJumpMetres)
        this.jumped = { metres };
      this.shown = { ...target };
      this.routeS = targetS;
      this.path = [];
      this.speed = 0;
      this.paceAt = null;
    };
    if (!this.shown || fix) {
      jumpTo(
        this.shown
          ? Math.hypot(target.x - this.shown.x, target.y - this.shown.y)
          : 0,
      );
      return;
    }
    const path = this.pathTo(target, targetS);
    const length = path ? pathLength(path) : Infinity;
    if (
      !path ||
      length > this.opts.teleportMetres ||
      // A long correction no step explains: a jump, not a sprint through the corridors.
      (!walked && length > this.opts.fadeJumpMetres)
    ) {
      jumpTo(
        Number.isFinite(length)
          ? length
          : Math.hypot(target.x - this.shown.x, target.y - this.shown.y),
      );
      return;
    }
    this.learnPace(path, length, now, walked);
    this.path = path;
  }
  /** The walker's pace: how much further ahead each estimate puts them, averaged over a second. */
  private learnPace(path: P[], length: number, now: number, walked: boolean) {
    const old = this.path;
    const a = old[0];
    const b = old[1];
    const c = path[1]!;
    const s = this.shown!;
    // Turning back: the dot does not carry its speed the wrong way.
    if (a && b && (b.x - a.x) * (c.x - s.x) + (b.y - a.y) * (c.y - s.y) < 0) {
      this.speed *= 0.2;
      this.pace = 0;
    } else if (this.paceAt !== null && now > this.paceAt) {
      const dt = now - this.paceAt;
      const gained = Math.max(
        0,
        Math.min(this.opts.maxSpeed, (length - pathLength(old)) / dt),
      );
      // A correction is not a pace: only walking teaches it.
      if (walked || gained < this.pace)
        this.pace += (gained - this.pace) * (1 - Math.exp(-dt / 0.9));
    }
    this.paceAt = now;
  }
  /** Arc length of the target on the route (applied once the animation arrives). */
  private pendingS: number | null = null;
  private pathTo(target: P, targetS: number | null): P[] | null {
    const from = this.shown!;
    if (this.route && this.routeS !== null && targetS !== null)
      return routeSlice(this.route, this.routeS, targetS);
    if (!this.walls.length || !crossesWalls(from, target, this.walls))
      return [from, target];
    return this.graph
      ? walkingPath(this.graph, this.walls, from, target)
      : [from, target];
  }
  /** Advance the animation by dt seconds; returns the point to draw. */
  step(dt: number): P | null {
    this.sinceStep += dt;
    // The last step was a while ago: the walk is over, only what is left of the way remains.
    if (this.sinceStep > 0.9) this.pace *= Math.exp(-dt / 0.2);
    if (!this.shown || this.path.length < 2) {
      this.speed *= Math.exp(-dt / this.opts.tau);
      return this.shown;
    }
    const remaining = pathLength(this.path);
    if (remaining < 0.005) {
      this.finish();
      return this.shown;
    }
    let move = this.advance(dt, remaining);
    // Walk the polyline: corners and doors are followed, never cut.
    let p = this.path[0]!;
    let i = 1;
    while (i < this.path.length && move > 0) {
      const q = this.path[i]!;
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d <= move) {
        move -= d;
        p = q;
        i++;
      } else {
        p = {
          x: p.x + ((q.x - p.x) / d) * move,
          y: p.y + ((q.y - p.y) / d) * move,
        };
        move = 0;
      }
    }
    this.path = [p, ...this.path.slice(i)];
    this.shown = p;
    if (this.path.length < 2) this.finish();
    else if (this.route && this.pendingS !== null && this.routeS !== null)
      this.routeS = projectOnRoute(this.route, p).s;
    else this.routeS = null;
    return this.shown;
  }
  /**
   * How far to move in this frame. Estimates arrive in steps (about two a second while walking); a
   * dot that heads for each one lurches at every footfall. Instead it walks at the walker's own
   * pace, a little behind the estimate, and only the difference corrects its speed.
   */
  private advance(dt: number, remaining: number) {
    const { tau, followSeconds, maxSpeed } = this.opts;
    const error = remaining - this.pace * followSeconds;
    const walking = Math.min(1, this.pace / 0.4);
    // Small errors are footfalls: correct them gently. Large ones are news.
    const urgency = Math.max(0, Math.min(1, (Math.abs(error) - 0.7) / 1.2));
    const gain = 2.6 - walking * (1 - urgency) * 1.5;
    const want = Math.max(0, Math.min(maxSpeed, this.pace + error * gain));
    this.speed += (want - this.speed) * (1 - Math.exp(-dt / tau));
    // Ease onto the last point instead of running into it.
    this.speed = Math.min(this.speed, maxSpeed, (remaining / 0.16) * 1.02);
    return Math.min(remaining, this.speed * dt);
  }
  private finish() {
    this.path = [];
    this.routeS = this.pendingS;
  }
  current() {
    return this.shown;
  }
  reset() {
    this.shown = null;
    this.path = [];
    this.routeS = null;
    this.pendingS = null;
    this.lastWalkAt = -Infinity;
    this.candidate = null;
    this.jumped = null;
    this.speed = 0;
    this.pace = 0;
    this.paceAt = null;
    this.sinceStep = Infinity;
  }
}
