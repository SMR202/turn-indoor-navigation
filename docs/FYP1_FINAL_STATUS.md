# FYP-1 final evaluation: positioning status (2026-11-27)

Checked against `TURN_FYP1_Final_Eval_Checklist.pdf` (26 Nov 2026) and the positioning plan in the mid-report source
(§9.4 "Positioning implementation and evaluation plan", 14 Oct 2026). Every row was verified in this repository on
2026-11-27 at `a88f00e`: code, tests, the recordings in `work/test-inbox` (private) and the API's analytics. Zaki keeps
the mapping and team rows in `ZakiNabeel/Turn-Mapper` `docs/FYP1_FINAL_STATUS.md`. §3 there is this file.

Status words: **Done**, **Partial**, **Not done**. Synthetic tests and simulations prove mechanics, not venue accuracy.

## 3. Live positioning (Muhammad Sameer)

| Deliverable (as promised)                                                                                                                                                         | Status                                 | Evidence                                                                                                                                                                                                                                                                                                                                                                         | What is left                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Freeze PDR parameters; labelled trials (still, bobbing, walking in place, normal, brisk) with manual step counts, start/finish markers, measured endpoints                        | **Partial**                            | `step-yaw-motion-v2` (`positioning-core/src/motion-guard.ts`) has not changed since 2026-10-03; trial labels and pace are in the recording schema (`engine.ts`). Earlier trials: 19/19 bobbing detections rejected, 10/10 kept on two walking recordings (development replay, [motion-filter experiment](../research/MOTION_GUARD_EXPERIMENT.md))                                | Declare v2 frozen. Record one fresh labelled set per phone with manual counts and a taped 10 m line. No labelled PDR trial has arrived since early October                                             |
| First positioning walks on C-F3: measured walks with manual step counts; C/B development routes, A held out                                                                       | **Not done**                           | No walk on any FAST floor was recorded. FAST floors were only opened in the app (28 Oct, 6 Nov, 14 Nov). One on-site observation (the dot moved the wrong way) led to the compass start ([ADR-0014](../decisions/0014-venue-georeference-and-orientation.md))                                                                                                                    | One site session on C-F3 (measured scale): 8–12 taped landmarks, Zaki's three C-F3 routes, **Mark where I am** at each landmark, send logs, `npm run eval`. Combine with the outside-person route test |
| Survey repeatability (magnetic + Wi-Fi): repeated Android station surveys on different days; correct / wrong / abstained; error only where reference coordinates are measured     | **Partial**                            | Pixel: 8 survey captures and 3 labelled queries, all on 2026-10-10. iPhone: 10 and 16 Oct. Matcher `station-rank-v2/v3` reports correct, wrong and abstained matches ([positioning status](workstreams/positioning/STATUS.md))                                                                                                                                                   | A second Android survey day at the same stations, then held-out queries. Stations have no measured coordinates yet                                                                                     |
| Particle-filter baseline: map-constrained, separate testable revision, collision handling, particle count and noise documented                                                    | **Done** (beyond the plan)             | `ParticleFusion` (`positioning-core/src/fusion.ts`, [ADR-0009](../decisions/0009-particle-filter-fusion.md)): walls and walkable areas, wall sliding ([ADR-0011](../decisions/0011-map-constraints.md)), 800 / 400 / 200 particles by phone tier, heading-bias and stride states; start hypotheses and recovery ([ADR-0019](../decisions/0019-start-hypotheses-and-recovery.md)) | Measured accuracy (same walks as row 2)                                                                                                                                                                |
| Independent-checkpoint ablations: PDR-only vs map-only vs radio correction vs combined, same checkpoint protocol                                                                  | **Partial** (development data only)    | `scripts/map-constraint-eval.ts`: component ablations (wall sliding, region estimate, route prior, reachability gate) and heading/stride errors over 16 recorded home walks and 22 simulated walks; beacon simulator for radio-only accuracy. All simulated or unlabelled                                                                                                        | Needs landmark-labelled walks (row 2). `npm run eval` finds 5 assisted walks and **0 landmark marks**, so no checkpoint error exists yet. Add a PDR-only / map / radio / combined switch to the replay |
| Navigation integration (shared with Shehryar): declared or radio start, fusion session, saved place, route, blue dot with uncertainty, lost / off-graph / no-route shown honestly | **Done in this app; not field-tested** | Visitor app (`apps/navigator`): search, route (Graphlib Dijkstra, step-free option), live dot with uncertainty disc, off-route, lost (grey) and "Position updated" states; tested in a browser and in replay                                                                                                                                                                     | A C-block walk on a phone                                                                                                                                                                              |
| O5: median independent-checkpoint error ≤ 3 m (FYP-2 target; FYP-1 should "show first measured walks")                                                                            | **Not done**                           | No measured walk                                                                                                                                                                                                                                                                                                                                                                 | Row 2 gives the first number                                                                                                                                                                           |

### Delivered beyond the plan (code, not measured)

BLE beacons (iBeacon and Eddystone, on-site calibration, beacon health, a planner that finds the fewest beacons for an
accuracy target); floor detection from the barometer with a floor belief ([ADR-0017](../decisions/0017-floor-belief.md));
compass start with venue georeference and per-phone learning; device profiles; a 3D MapLibre visitor app with voice and
vibration guidance, search and offers; TURN Studio (map editing, draw or trace a floor, room detection); a development
API; Android and iPhone native sensor modules and builds. 19 ADRs; `npm run check` passes with 370 tests (2026-11-27).

### Integration with the other two repositories

- This app imports TURN-Mapper per-floor exports unchanged: 14/14 FAST floors validated, routes found (2026-10-28).
- It does not read the cross-floor links of TURN-Mapper contract 0.1.3 yet, so FAST floors stay separate venues here.
  The note in [venue packages](workstreams/venue-packages/STATUS.md) that FAST floors cannot be linked predates 0.1.3.
- This repository's CI does not run TURN-Mapper's contract fixtures.

## Conflicts between documents (to settle as a team)

1. **Where positioning lives.** The mid-report draft names `shehryarf67/TURN-Field-Test` as the positioning repository.
   Positioning is here, and TURN-Field-Test has its own Kotlin particle filter, PDR, Wi-Fi and barometer code
   (all commits by Shehryar). Two apps with overlapping positioning need one explanation for the panel.
2. **Beacons.** The report frames the contribution as existing Wi-Fi + phone sensors + map, with BLE as an optional
   sparse experiment in FYP-2. Zaki's poster says "No beacons. No new hardware." This repository is now beacon-first
   (beacons ordered; the simulated room-level plan for C-F4 uses 22). The poster in `work/poster` says Bluetooth
   beacons. Declare the change with its reason, or present beacons as the sparse-BLE experiment.
3. **Timeline.** The report has Iteration 2 Oct–Dec 2026, Iteration 3 Jan–Mar 2027 and Iteration 4 Mar–May 2027.
   Zaki's poster shows four frames (Aug–Sep, Oct–Nov, Dec–Feb, Mar–May). The poster in `work/poster` shows six monthly
   iterations. Use the report's iterations on any poster.
4. **Two posters** exist (Turn-Mapper `docs/poster` and `work/poster`). Pick one.
5. The checklist header says "Sir Shams Farooq". The poster guidelines require "Mr.".
6. The checklist lists the outside-person route test on C-F3 as a commitment. The 14 Oct draft says "if possible".
   The submitted report was not available here to check.
7. The [positioning status](workstreams/positioning/STATUS.md) reports replay standing drift falling from 49.9 m to 1.9 m on
   the five assisted walks. Today's replay of the same walks gives 11.4 m. The later filter changes have not been
   re-checked on these walks.

## Repository evidence

GitHub `main` stops at 2026-09-24 with 13 commits. The other 105 commits are only on `codex/native-step-comparison`,
which is why the contributor graph and Zaki's status could not see this work. Merge it into `main` before the evaluation.

## Next actions, in order

1. Merge `codex/native-step-comparison` into `main` on GitHub.
2. Agree conflicts 1–3 with Zaki and Shehryar, and the supervisor.
3. One C-F3 session: landmarks, Zaki's three routes with landmark marks, the outside tester, a labelled PDR set, and a
   second Android station survey. That turns rows 1, 2, 3 and 5 into measured results.
4. Replay those walks as PDR-only, map-only, radio and combined (the ablation table) and report the first median error (O5).
