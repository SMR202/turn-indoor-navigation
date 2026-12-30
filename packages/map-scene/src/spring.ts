/**
 * Critically damped springs, solved exactly for any frame length: the same motion at 30, 60 or
 * 120 frames a second, no overshoot, and the speed carries over when the target changes. That last
 * part is what makes motion feel continuous: a new target never restarts an animation.
 */
export type Spring = { value: number; velocity: number };

/** One frame towards `target`. `omega` (1/s) is the stiffness: about 4 / omega seconds to settle. */
export function stepSpring(
  s: Spring,
  target: number,
  omega: number,
  dtSeconds: number,
): Spring {
  const dt = Math.max(0, Math.min(1, dtSeconds));
  const d = s.value - target;
  const k = (s.velocity + omega * d) * dt;
  const e = Math.exp(-omega * dt);
  return {
    value: target + (d + k) * e,
    velocity: (s.velocity - omega * k) * e,
  };
}

/** The same for an angle in degrees: the short way round, never faster than `maxRate` (deg/s). */
export function stepAngleSpring(
  s: Spring,
  targetDeg: number,
  omega: number,
  dtSeconds: number,
  maxRate = Infinity,
): Spring {
  const turn = ((((targetDeg - s.value) % 360) + 540) % 360) - 180;
  const n = stepSpring(s, s.value + turn, omega, dtSeconds);
  if (Math.abs(n.velocity) <= maxRate && Math.abs(s.velocity) <= maxRate)
    return n;
  const velocity = Math.max(-maxRate, Math.min(maxRate, n.velocity));
  return { value: s.value + velocity * Math.min(1, dtSeconds), velocity };
}

/** Close enough to stop drawing frames. */
export const springAtRest = (s: Spring, target: number, eps: number) =>
  Math.abs(s.value - target) < eps && Math.abs(s.velocity) < eps * 2;
