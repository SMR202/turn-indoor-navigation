# ADR-0022: one motion system for the dot, the camera and the sheet

Date: 2026-12-30
Status: ACCEPTED (not yet seen on a phone)

Context and evidence: the owner asked for motion better than the large map apps. EXPERIMENT RESULT (headless browser, demo venue, `scripts/motion-check.cjs`; and a simulated walk): the dot nearly stopped at every step, the view jumped 29 m in one frame when the camera took over, and any zoom ended following. Several timed animations restarted each other.

Decision:

- Everything that moves on the map is a critically damped spring stepped once per drawn frame (`@turn/map-scene` `spring.ts`). A new target keeps the current speed, so nothing restarts or overshoots, and 30 and 120 frames a second give the same motion.
- `CameraRig` eases the _distance_ between camera and dot, not the camera. Once there, the dot keeps its place on the screen at any speed. The map turns at most 95 degrees a second.
- A pinch or the zoom buttons keep following, at the person's zoom. Dragging the map more than 56 pixels ends it and offers Re-centre.
- The dot moves at the walker's learned pace between steps (`display-pose.ts`). It is display only: the position estimate does not change.
- The overview turns a long building a quarter turn when that is clearly larger, with the entrance at the bottom.
- The sheet is one persistent surface with three stops. It follows the finger, rubber-bands at the ends, and carries the speed of a flick.
- Motion shows what changed; screens do not fade in for decoration. With reduced motion, map transitions, route drawing and floor changes are immediate. While following, the map still moves with the walker.

Alternatives considered: MapLibre's own `easeTo` per update (restarts every time, so it shivers); a motion library for the map (cannot drive the map camera on both platforms).

License/platform implications: none; no new dependency.

Consequences and risks: the camera is set on every frame on phones too, which costs battery and may be too much for older ones. Performance tiers still choose the flat map there.

Validation / revisit trigger: unit tests (`motion.test.ts`, `display-pose.test.ts`, `tokens.test.ts`) and the browser script. Revisit after the first walk with a real iPhone and Android phone: frame rate, battery, and whether the smoothed dot feels late (0.36 m behind in simulation).
