# Plan 006 — Multi-floor field test (FAST, Android and iPhone)

Status: ACTIVE (2026-11-30). Owner: Muhammad Sameer. Tests [ADR-0017](../../decisions/0017-floor-belief.md) (floor belief) and
[Plan 005 §6](005-turn-masterplan-excellence.md) (multi-floor navigation) on real stairs and lifts for the first time.

## 1. What can be tested today (checked in this repository, 2026-11-30)

| Piece                                                    | State                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Floor detector + floor belief (`positioning-core/floor`) | Built; 16 tests on **simulated** pressure only. Thresholds are PROPOSED defaults. No building recording exists.                                                                                                                        |
| Automatic floor switch in the visitor app                | Runs whenever the live dot is on in a venue with **more than one floor** (`useFloorSensing`), navigating or not. Wrong floor while navigating gives "You are on … Here is a new route".                                                |
| Routes between floors                                    | Only in the **TURN Demo Centre** (fictional; Ground + Level 1, stairs and lift).                                                                                                                                                       |
| FAST floors                                              | **14 separate venues**: no route, no floor switch between them. Merging a block gives 0 stair/lift links: floors are not in one frame and only 0–3 stairs and 0–1 lifts per floor are labelled (lifts only on C-B1, C-GF, C-F2, C-F5). |
| Beacons as floor votes                                   | Needs placed beacons on two floors. FAST has **1** (C-F4, Beacon 1, 28 Oct). Home has 9 on one floor.                                                                                                                                  |
| Pressure in walk logs                                    | **Recorded since 2026-11-30** in builds started by `npm run demo` (see §5). No log from a building exists yet.                                                                                                                         |

So multi-floor is tested in three layers: **detection** today on real FAST stairs (using the Demo Centre as the
two-floor venue), **routing across real FAST floors** after Zaki's building package, and **tuning** after pressure
is logged.

## 2. Today on campus: floor detection (no code change)

Setup: `npm run demo` on the laptop; both phones on the same network (laptop Mobile Hotspot if FAST Wi-Fi blocks them).
Use **C block** (stairs on every floor, a lift on GF). Carry a stopwatch (the second phone's clock is fine).

**Step 0, each phone:** open TURN Demo Centre → any destination on Level 1 → Start → walk to the stairs prompt. The card
says either _"The map follows you to the new floor"_ (barometer found) or _"Tap when you are there"_ (no barometer: that
phone can only change floor by beacons or a tap; record it and skip its barometer runs).

For each run: start the live dot at the Demo Centre stairs, on Ground for an up run and on Level 1 for a down run.
Stand still 10 s at the foot of the real staircase, then climb or descend at normal pace and stop on the landing. Note
the seconds from stepping onto the landing to the map switching. The Demo Centre has only two floors, so a two-floor
climb or lift ride at FAST should still show Level 1.

| #     | Run                                           | Each phone      | What passes                             |
| ----- | --------------------------------------------- | --------------- | --------------------------------------- |
| S1–S4 | Stairs up 1 floor, phone in hand              | 4 (2 per stair) | Switch within 10 s of the landing       |
| S5–S8 | Stairs down 1 floor, phone in hand            | 4               | Same                                    |
| P1–P4 | Same, phone in trouser pocket (2 up, 2 down)  | 4               | Same                                    |
| T1–T2 | Two floors in one go (GF→F2, F2→GF)           | 2               | One switch, not two and not none        |
| L1–L4 | Lift: GF→F2, F2→GF, GF→F1, F1→GF              | 4               | Switch within 10 s of the doors opening |
| H1    | Stop on the half-landing for 20 s, then go on | 1               | No switch on the half-landing           |
| C1    | Walk a flat corridor 5 min, through doors     | 1               | **No** switch (false positive check)    |
| C2    | Stand 2 min by a door people keep opening     | 1               | **No** switch                           |
| C3    | Start up the stairs, turn back after 5 steps  | 1               | No switch, or a switch back within 10 s |

That is 19 floor changes per phone (S, P, T, L, H1) plus three controls, close to the 20 in ADR-0017's target: **a wrong floor shown for more than 10 s in at
most 1 of 20 changes**. Write each result as `auto Ns`, `tapped`, `wrong floor Ns` or `false switch`.

| Run | Phone | Stair / lift | From → to | Hand / pocket | Result | Note |
| --- | ----- | ------------ | --------- | ------------- | ------ | ---- |
|     |       |              |           |               |        |      |

Also, once per phone: **Not here?** after each lift ride, to check the dot restarts at the landing with a wide circle
(Plan 005 §6 step 3).

## 3. Beacon floor votes (if beacons are with you)

Place one beacon at the C-F3 stair landing and one at C-F4's (Beacon 1 is already on C-F4). This only becomes a
TURN test once C-F3 and C-F4 are one venue (§4); until then, check with **Beacons → Nearby** that each landing hears
its own floor's beacon at least 10 dB above the other floor's (a slab costs 15–20 dB). Note both readings on both landings.

## 4. Real FAST routes between floors (C block built here, 2026-11-30)

No longer blocked: `npm run building -- fast-isb-C` builds **FAST-NUCES Islamabad - C Block** (7 floors) from the
exports ([ADR-0020](../../decisions/0020-buildings-from-floor-exports.md)); the app lists it instead of the seven
floors. Before walking, check on site and write into `work/private/buildings/fast-isb-C.manifest.json`: the storey
height (steps × riser), which floors each stair and the lift stop at (the report marks 7 inferred landings with "?"),
the ground-floor lift landing (missing from the export, so no step-free route from the ground floor yet), and one taped
corridor per floor. Then rebuild and:

1. Read `work/private/buildings/fast-isb-C.report.html`: every stair and lift links the floors it really serves.
2. Route Ground floor → C-405 by stairs, then step-free (lift). Check the route takes the right stair.
3. Walk both, each phone: the stairs prompt, the automatic switch, the dot at the new landing, arrival. Repeat once
   getting off on the wrong floor on purpose (expect "You are on … Here is a new route").

## 5. Code before the tuning round (my side)

- **Done (2026-11-30, JavaScript only, no new APK):** walk logs carry the barometer samples exactly as the floor detector
  received them, the detector's settings and the floor decisions (barometer changes, beacon votes that moved the belief,
  route hints, taps on "I'm on …"). Each log covers one floor. In a build started by `npm run demo`:
  1. After the runs, open **Settings → Walk logs (test build) → Send walk logs**. The laptop saves them in
     `work/test-inbox`; the demo window must still be running.
  2. On the laptop, `npm run replay:floors` prints each walk's replayed changes next to what the phone decided. It should
     say "reproduces the phone exactly".
  3. Then sweep, for example `npm run replay:floors -- --sweep threshold=0.5,0.6,0.7 --sweep settleSeconds=1.5,2.5`,
     and score each setting against the §2 run sheet (the phone's own decisions are not ground truth).
- Then set the storey height and thresholds from the data (ADR-0017 revisit trigger), re-run §2 and report the score
  against the 1-in-20 target.

## 6. Data rules

The FAST maps and recordings stay in `work/` (git-ignored). Screens for posters and reports come from the Demo Centre only.
