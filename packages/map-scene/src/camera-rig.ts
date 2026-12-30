import type { P } from './scene';
import { stepAngleSpring, stepSpring, type Spring } from './spring';

/** The camera as the renderers know it; the centre is in venue metres. */
export type CameraPose = {
  x: number;
  y: number;
  bearing: number;
  pitch: number;
  zoom: number;
  /** The part of the screen covered at the top and bottom (pixels). */
  top: number;
  bottom: number;
  /** Where the centre sits in what is left, as a fraction of the way down. */
  dotAt: number;
};
export type CameraWant = {
  /** Map bearing (degrees); null keeps the current one. */
  bearing: number | null;
  pitch: number;
  zoom: number;
  top: number;
  bottom: number;
  dotAt: number;
};

/** Fastest the map may turn (degrees a second): quicker turns make the room seem to spin. */
export const MAX_TURN_RATE = 95;
const OMEGA = { centre: 5.5, bearing: 3.4, pitch: 3.2, zoom: 3.4, frame: 7 };
/** A dot that moves further than this in one frame was moved, not walked (metres). */
const HOP_METRES = 0.6;
/** How far a pinch may take the zoom from what the camera director wants, while still following. */
const ZOOM_BIAS = { min: -3, max: 2.5 };

/**
 * Follows the dot. The dot is always the target; what eases is the *distance* between the camera
 * and the dot, so taking over from anywhere glides in without a cut, and once there the dot stays
 * exactly where it belongs on the screen however fast it moves. Everything carries its speed, so
 * the rig can be interrupted and re-aimed at any moment.
 *
 * Pure: renderers hand it frame times and apply what it returns.
 */
export class CameraRig {
  private ox: Spring = { value: 0, velocity: 0 };
  private oy: Spring = { value: 0, velocity: 0 };
  private bearing: Spring = { value: 0, velocity: 0 };
  private pitch: Spring = { value: 0, velocity: 0 };
  private zoom: Spring = { value: 0, velocity: 0 };
  private top: Spring = { value: 0, velocity: 0 };
  private bottom: Spring = { value: 0, velocity: 0 };
  private dotAt: Spring = { value: 0.5, velocity: 0 };
  private bias = 0;
  private wanted = 0;
  private from: CameraPose | null = null;
  private last: P | null = null;
  engaged = false;

  /** Take over from where the map is now (also after a gesture). Keeps the person's zoom. */
  engage(from: CameraPose) {
    this.from = from;
    this.engaged = true;
  }
  /** Stop following; the next `engage` starts without an own zoom. */
  release() {
    this.engaged = false;
    this.from = null;
    this.last = null;
    this.bias = 0;
  }
  /** The person zoomed while following: keep the level they chose, relative to the director's. */
  holdZoom(zoom: number) {
    this.bias = Math.max(
      ZOOM_BIAS.min,
      Math.min(ZOOM_BIAS.max, zoom - this.wanted),
    );
  }
  /** Zoom buttons while following. */
  nudgeZoom(delta: number) {
    this.holdZoom(this.wanted + this.bias + delta);
  }
  step(dtSeconds: number, dot: P, want: CameraWant): CameraPose {
    this.wanted = want.zoom;
    const f = this.from;
    if (f) {
      const at = (value: number): Spring => ({ value, velocity: 0 });
      this.ox = at(f.x - dot.x);
      this.oy = at(f.y - dot.y);
      this.bearing = at(f.bearing);
      this.pitch = at(f.pitch);
      this.zoom = at(f.zoom);
      this.top = at(f.top);
      this.bottom = at(f.bottom);
      this.dotAt = at(f.dotAt);
      this.from = null;
    }
    const dt = dtSeconds;
    // The dot was moved, not walked (a scanned code, a new floor): glide over, do not cut.
    const hop =
      this.last && !f
        ? { x: this.last.x - dot.x, y: this.last.y - dot.y }
        : null;
    if (hop && Math.hypot(hop.x, hop.y) > HOP_METRES) {
      this.ox = { ...this.ox, value: this.ox.value + hop.x };
      this.oy = { ...this.oy, value: this.oy.value + hop.y };
    }
    this.last = { x: dot.x, y: dot.y };
    this.ox = stepSpring(this.ox, 0, OMEGA.centre, dt);
    this.oy = stepSpring(this.oy, 0, OMEGA.centre, dt);
    this.bearing =
      want.bearing === null
        ? stepSpring(this.bearing, this.bearing.value, OMEGA.bearing, dt)
        : stepAngleSpring(
            this.bearing,
            want.bearing,
            OMEGA.bearing,
            dt,
            MAX_TURN_RATE,
          );
    this.pitch = stepSpring(this.pitch, want.pitch, OMEGA.pitch, dt);
    this.zoom = stepSpring(this.zoom, want.zoom + this.bias, OMEGA.zoom, dt);
    this.top = stepSpring(this.top, want.top, OMEGA.frame, dt);
    this.bottom = stepSpring(this.bottom, want.bottom, OMEGA.frame, dt);
    this.dotAt = stepSpring(this.dotAt, want.dotAt, OMEGA.pitch, dt);
    return {
      x: dot.x + this.ox.value,
      y: dot.y + this.oy.value,
      bearing: this.bearing.value,
      pitch: this.pitch.value,
      zoom: this.zoom.value,
      top: this.top.value,
      bottom: this.bottom.value,
      dotAt: this.dotAt.value,
    };
  }
}

/** Two camera poses that would look the same on screen (nothing to send to the map). */
export function samePose(a: CameraPose | null, b: CameraPose) {
  return (
    a !== null &&
    Math.abs(a.x - b.x) < 0.0005 &&
    Math.abs(a.y - b.y) < 0.0005 &&
    Math.abs(a.bearing - b.bearing) < 0.005 &&
    Math.abs(a.pitch - b.pitch) < 0.005 &&
    Math.abs(a.zoom - b.zoom) < 0.0005 &&
    Math.abs(a.top - b.top) < 0.05 &&
    Math.abs(a.bottom - b.bottom) < 0.05 &&
    Math.abs(a.dotAt - b.dotAt) < 0.0005
  );
}

/**
 * What a finger did to a map that is following the walker. A pinch around the dot is someone
 * wanting a closer look, not someone leaving: following goes on at their zoom. Dragging the dot
 * away from its place ends it.
 */
export const LEAVE_PX = 56;
export const gestureLeaves = (dotOffsetPx: number) => dotOffsetPx > LEAVE_PX;
