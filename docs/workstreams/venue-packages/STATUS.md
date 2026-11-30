# Venue packages workstream

Updated: 2026-11-30.

## Buildings from single-floor exports — 2026-11-30

DECISION: [ADR-0020](../../../decisions/0020-buildings-from-floor-exports.md). IMPLEMENTED: `buildBuilding` (`packages/venue-model/src/building/`): wall-sample ICP alignment onto a reference floor, positive building frame, `elevationMetres` per floor, stairs and lifts grouped into vertical cores by position (inferred landings for unlabelled floors, single-lift rule), connector edges, room-number level check, `supersedes`. `npm run building -- init <id> --floors <prefix> --reference <floor>` writes a manifest; `npm run building -- <id>` builds, checks every start-to-place route (also step-free) and writes a private report; `npm run building:migrate -- <id> [--apply]` moves beacon layouts (backup first). The API serves `work/private/buildings/*.json`, hides superseded floors from the list and answers their ids with `movedTo`; the visitor app opens the building at the same marker. A climb through several floors is one "Take the stairs up to Floor 4" step.

EXPERIMENT RESULT (private FAST C block, this computer): 7 floors aligned onto C-F3 (C-F4 96% of walls within 0.5 m, others 52–67%, median gaps 0.07–0.24 m, rotation < 0.3°; scale corrections ×0.96–×1.21); 4 cores (lift B1→F5, three stair cores, 7 inferred landings to confirm); 868 of 868 routes, 576 step-free (no lift landing on the ground floor in the export). Browser check: route Ground floor → Floor 4 by stairs; an old C-F4 marker opens the building on Floor 4. The one C-F4 beacon moved to the building. Not yet walked on site.

Next: site check (storey height, which stairs and lift stop where, the ground-floor lift landing, a taped corridor per floor) into the manifest; then A and B blocks (B-F1 and B-F2 are swapped: set their levels in the manifest); then the campus (ADR to come).

## Studio map edits; one building from separate floors — 2026-11-06

IMPLEMENTED: Studio map edits live in venue content and are applied on load (`applyVenueEdits`); TURN-Mapper packages stay unchanged. FIXED: `mergeFloor` now accepts floors exported as separate venues (their QR markers join the merged venue).

EXPERIMENT RESULT (private FAST export, this computer): merging each block's floors gives 0 stair or lift links. The floors are not in one frame (for example C-GF 49 × 21 m, C-F3 57 × 25 m, scales from different references), and only 0–1 stairs or lifts per floor are labelled. A campus with a building and floor picker and routes between floors needs TURN-Mapper building packages: floors aligned in one frame, stairs and lifts labelled. Reported for Zaki in [Plan 004 §8](../../../plans/active/004-turn-1.0.md).

## Several private venues; TURN-Mapper floors added — 2026-10-28

IMPLEMENTED: `npm run venue:add -- <package | folder>` validates packages (schema, wall crossings, every anchor-to-place route), prints their scale notes and stores them as `work/private/venues/<venueId>.json` (ignored) without touching the home plan. On every start the API serves the home plan and every stored package LAN-only (`syncPrivateVenues`): a new file adds its venue, a changed revision replaces the published map in place (beacon setups kept), broken files and ids of shared venues are skipped. TURN-Mapper packages are used unchanged (schema v1, metres, x right / y up). [Workflow](../../LOCAL_VENUES.md).

EXPERIMENT RESULT (this computer): the 14 floors of a TURN-Mapper export of a university campus (private, outside Git) validate with no wall crossings and every route found; the API lists them beside the home plan and the demo venue; in the browser one floor opened with its room labels and drew a route. FACT (export provenance): four floors have a scale from measured room sizes, ten an estimate; seven floors left out 1–2 destinations not connected to the map graph. Those are fixed in TURN-Mapper by its maintainer, not by editing JSON. Not yet opened on a phone or walked on site.

## Current state

Schema v1 gains backward-compatible optional/default room labels/polygons, windows, plan-derived provenance and guided test courses. Metric geometry retains exact feet/inch conversion. `venue:load` validates and bundles a private local package; postinstall prepares local selection or public synthetic fallback. Source/derived private artifacts remain ignored. [Workflow](../../LOCAL_VENUES.md).

## Validation / limitations

Tests cover conversion, course/anchor agreement, bounds and proper graph/wall intersections. `venue:validate` additionally checks all anchor-to-POI routes and test wall intersections. These do not establish as-built geometry, furniture/clearance, tangent/collinear intersections or accessibility. Unlabelled wall thicknesses/offsets stay explicit in package provenance.

## Next action

Verify inferred geometry against on-site measurements before treating routes as surveyed. Transfer private packages explicitly between machines. Do not commit plans/derived maps to the public repository. Download/cache updates remain future work.
