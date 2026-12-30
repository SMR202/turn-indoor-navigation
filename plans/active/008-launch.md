# Plan 008: launch

Made 2026-12-30 from the owner's brief: make TURN a production product for visitors and for the people who set it up and manage it, while the beacons are in transit. The reasoning, the review of all three repositories and the timeline are in the [launch master plan](https://claude.ai/artifact/RzKkHuZzCCt7TVFX3fVvbF). This file is the checklist.

DECISION: launch in two steps. **Launch 1** needs no beacons: maps, search, routes, step-by-step guidance, and QR codes that say where the visitor stands. **Launch 2** adds the live position once it is measured in a building.

## Launch 1

- [x] One codebase: `ios-dev-build` and `claude/turn-smoothness` combined, visitor app bundles again
- [x] Password sign-in, invitations, limits, backups, retention, privacy page
- [x] Server image; Studio, visitor web app and API on one address
- [x] Studio imports a whole TURN-Mapper building; codes any phone camera opens
- [x] Motion, zoom, sheet, accessibility and look of the visitor app and Studio ([ADR-0022](../../decisions/0022-one-motion-system.md)); still to be judged on real phones
- [x] Store variant of the visitor app with its beacon module, and CI that builds it
- [ ] Owner: hosting account and domain, then deploy ([deployment](../../docs/DEPLOYMENT.md))
- [ ] Owner: Google Play and Apple developer accounts, final app id, 12 Android testers
- [ ] Owner: a venue's written permission to publish its map (FAST is not confirmed)
- [ ] Load that venue from TURN-Mapper v0.5.0 packages, fix names and hours, print and mount codes
- [ ] Release build used on a real iPhone and a real Android phone in that venue
- [ ] Ten people who do not know the building find ten places: at least 9 of 10 routes without help

## Launch 2

- [ ] Beacon day: mount, set up with a setup code, calibrate ([beacon setup](../../docs/BEACON_SETUP.md))
- [ ] Walks with marked true positions on both phones
- [ ] Median error at most 2 m, 90% within 4 m, wrong floor in at most 1 of 20 changes ([Plan 005](005-turn-masterplan-excellence.md))
- [ ] Turn on live position for the venue (Studio, Settings; off by default, so Launch 1 shows steps)

## Later

Venues shown only to invited people; email invitations; a second machine; ideas from TURN-Field-Test (arrival detection, "not in this building") reimplemented in the shared runtime.
