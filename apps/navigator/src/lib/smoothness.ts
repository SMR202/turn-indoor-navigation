import { TimingRing, type TimingSummary } from '@turn/positioning-runtime';
import { load, save } from './storage';

/**
 * The smoothness meter (Settings > This phone): how evenly this phone draws the JavaScript side of
 * the app, and how long positioning takes per sensor event, so two phones or two builds can be
 * compared on the same walk. Off unless switched on; it watches nothing while off.
 */

/** A normal frame at 60 a second. Frames over 1.5 of these count as slow. */
const NORMAL_FRAME_MS = 1000 / 60;

const frames = new TimingRing(600);
let watchers = 0;
let last: number | null = null;
let raf: number | null = null;

function tick(t: number) {
  // A gap over half a second is the app in the background or a screen change, not a frame.
  if (last !== null && t - last < 500) frames.add(t - last);
  last = t;
  raf = watchers > 0 ? requestAnimationFrame(tick) : null;
}

/** Starts watching frames; returns the function that stops (when nobody else is watching). */
export function watchFrames() {
  watchers++;
  if (raf === null && typeof requestAnimationFrame === 'function') {
    last = null;
    frames.clear();
    raf = requestAnimationFrame(tick);
  }
  return () => {
    watchers = Math.max(0, watchers - 1);
    if (watchers === 0 && raf !== null) {
      cancelAnimationFrame(raf);
      raf = null;
    }
  };
}

/** The latest frames (about the last ten seconds at 60 a second). */
export function frameSummary(): TimingSummary | null {
  return frames.summary(NORMAL_FRAME_MS);
}

export type SmoothnessReading = {
  /** When it was taken (ms since 1970). */
  at: number;
  venueId: string;
  frames: TimingSummary | null;
  /** Time to handle one motion event while live positioning ran (ms). */
  positioning: TimingSummary | null;
};

const KEY = 'smoothness-last';
export const lastReading = () => load<SmoothnessReading | null>(KEY, null);
export const keepReading = (r: SmoothnessReading) => save(KEY, r);

const ms = (v: number) => (v < 10 ? v.toFixed(1) : Math.round(v).toString());

/** One short line: frames a second, share of slow frames, positioning time per event. */
export function describeReading(
  r: Pick<SmoothnessReading, 'frames' | 'positioning'>,
) {
  const parts: string[] = [];
  if (r.frames) {
    parts.push(`${Math.round(1000 / r.frames.medianMs)} fps`);
    parts.push(`${Math.round(r.frames.slowShare * 100)}% slow frames`);
    parts.push(`worst ${ms(r.frames.maxMs)} ms`);
  }
  if (r.positioning)
    parts.push(
      `positioning ${ms(r.positioning.medianMs)} ms (95%: ${ms(r.positioning.p95Ms)} ms)`,
    );
  return parts.length ? parts.join(' · ') : 'Measuring…';
}
