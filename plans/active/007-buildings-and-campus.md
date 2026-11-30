# Plan 007 — Buildings and campus: every FAST floor navigable

Status: ACTIVE (2026-11-30). Owner: Muhammad Sameer. Builds on [Plan 005 §6](005-turn-masterplan-excellence.md) and
[ADR-0020](../../decisions/0020-buildings-from-floor-exports.md); field test in [Plan 006](006-multi-floor-field-test.md).

Goal: a stranger opens "FAST C Block", searches a room, and is guided from the entrance up the right stairs (or lift,
step-free), the map following them to the new floor and the dot restarting on the right landing; later the same across
blocks and the outdoor paths between them. Decisions (2026-11-30): C block first, then A and B; blocks have some indoor
links; B-F1 and B-F2 exports are swapped; OpenStreetMap and satellite imagery may be used.

Principles: source exports stay untouched (buildings are derived and rebuilt); stairs and lifts are vertical cores that
span floors (IMDF-compatible thinking: level ordinal plus vertical relationships); floors change only at a core;
every automatic step reports its confidence.

## Phases

- [ ] **0. Site facts (C block, 45 min):** storey height (steps × riser on GF→F1 and F3→F4); which floors each stair
      serves; lift stops and restrictions; entrances with a GPS reading each; indoor links to A/B; one taped corridor
      per floor. Into `work/private/buildings/fast-isb-C.manifest.json` (`storeyHeightMetres`, `cores.add`/`exclude`,
      per-floor `transform` if an overlay is off).
- [x] **1. Building builder (2026-11-30):** `buildBuilding`, `npm run building`, report, synthetic tests.
- [x] **2. Serve and migrate (2026-11-30):** API serves buildings and hides superseded floors; `movedTo` redirect keeps
      old markers working; `npm run building:migrate` moved the C-F4 beacon; floor names; one floor-change step for a
      multi-floor climb; demo picks the Wi-Fi address.
- [ ] **3. Positioning across floors:** pass `elevationMetres` to floor sensing (now a fixed 3.6 m); keep stride,
      heading bias and device offset when the live dot restarts on a new floor; a core prior in `FloorBelief` (a
      barometer event far from any stair or lift is doubted); "in lift" until the doors open; beacon planner proposes a
      beacon at every core landing. Walk logs with pressure and floor events: done in a parallel session (2026-11-30).
- [ ] **4. Studio building tools:** stacked floors with transparency and the alignment numbers; nudge a floor; add,
      move or remove core landings; rebuild and publish. Trace a floor over the floor below.
- [ ] **5. Campus:** build A and B (B manifest swaps F1/F2); georeference each building by fitting its outline to
      OpenStreetMap footprints (one Overpass query for the campus area), checked on satellite imagery; a campus record
      with outdoor paths (OSM footways plus manual edges) and the indoor links; routes across buildings; indoor ↔
      outdoor hand-over with GPS (`entryFix`); entrances as first-class places. New ADR.

Later, only for a paying venue: share-a-place links, kiosk "You are here", Urdu labels, IMDF export (Apple Maps
indoor), multi-floor 3D stacking, heatmaps, restricted or timed areas, asset tracking.

## Verification

Synthetic tests for every rule; on the private C block: every floor ≥ 45% of walls within 0.5 m and median gap ≤ 0.3 m
(or a hand transform), every core links the floors it serves on site, every place reachable by stairs and step-free
where the lift stops; browser route Ground floor → Floor 4 both ways; Plan 006 §2 and §4 on both phones; old markers
open the building.
