# TURN — indoor navigation platform

TURN powers its own reference app and future venue apps/SDK integrations. Centaurus is a prospective first pilot, not a core dependency. Product slices and measured positioning research progress together.

## Start and resume

[AGENTS](AGENTS.md) → [project state](docs/PROJECT_STATE.md) → relevant [workstream](docs/workstreams/README.md). See [architecture](docs/ARCHITECTURE.md), [roadmap](docs/ROADMAP.md), [handoff](docs/HANDOFF.md) and [ADRs](decisions/README.md).

## Setup

Use Node **24.19.0** (.nvmrc), npm 10/11 and Git. No secrets/database/services required.

```sh
git clone https://github.com/SMR202/turn-indoor-navigation.git
cd turn-indoor-navigation
npm ci
npm run check
npm run web
```

Existing checkout: pull your working branch, then `npm ci`. Commit the root lockfile after dependency changes; do not create separate app lockfiles. [.env.example](.env.example) documents zero-configuration setup.

From the repository root, launch the phone app with `npm start -- --go --lan` (or `npm run mobile -- --go --lan`). Both explicitly target `apps/mobile`. Do not run bare `npx expo start` from the repository root: Expo will choose its default `AppEntry.js` and fail to find `../../App`. For direct CLI use, run `npx expo start apps/mobile --go --lan`.

| Command                | Purpose                                           |
| ---------------------- | ------------------------------------------------- |
| `npm run mobile`       | Start Expo; open on compatible Expo Go device     |
| `npm run web`          | Browser preview                                   |
| `npm run export:web`   | Static bundle in apps/mobile/dist                 |
| `npm run check`        | Types, unit tests, lint, format, local docs links |
| `npm test`             | UI-independent contracts/venue/routing tests      |
| `npm run format`       | Format active code/docs                           |
| `npm run platform`     | API, TURN Studio and visitor app for development  |
| `npm run build:server` | The hosted server in dist/server                  |

The SDK 57 app supports private, locally bundled plan-derived maps, room selection, zoom, guided test courses, saved calibration, walked trails and endpoint evaluation. A fresh clone uses the fictional demo; private plans are deliberately excluded from Git. See [local venues and guided testing](docs/LOCAL_VENUES.md). Experimental step/yaw tracking and replay are implemented; physical accuracy is unmeasured. [Phone testing](docs/PHONE_TESTING.md) covers the sensor protocol. [Phone remote](docs/PHONE_REMOTE.md) takes screenshots and drives TURN on the test iPhone and Android phones from the computer. [Demo laptop](docs/DEMO_LAPTOP.md): `npm run demo` serves the phones from one window; `npm run demo:kit` packs another computer.

New **Survey** tab: magnetic fingerprints on both phones, optional Android Wi-Fi, independent recognition and confirmed navigation recovery. Follow the [fingerprint testing guide](docs/FINGERPRINT_TESTING.md); this station pilot does not yet continuously correct PDR. The interface now uses Navigate / Survey / Tests tabs.

## Structure

The home screen now offers one-floor room-to-room guidance. **Tests, calibration & recordings** retains the diagnostic workflow and one-tap transfer. Follow the [navigation phone protocol](docs/NAVIGATION_TESTING.md) for start/alignment, turn guidance, arrival confirmation and location recovery.

For one-tap test transfers, run `npm run phone:tests` instead of the plain mobile command. It starts Expo and a private LAN inbox together. In **Saved runs**, tap **Send all saved tests to computer**, then tell Codex “check the new runs”. See [phone testing](docs/PHONE_TESTING.md#one-tap-transfer-to-this-computer).

For Pixel/Android motion testing, use the [TURN Android development build 3](docs/ANDROID_TEST_BUILD.md). The original permission-enabled build still delivered sparse display-frame snapshots. Build 2 captures timestamped readings on a dedicated sensor thread and sends preserved batches. SDK 57 and the iPhone Expo Go path remain; physical recovery still needs verification.

- apps/mobile: Expo reference client.
- packages/contracts: versioned observations, poses, anchors, routes.
- packages/venue-model: runtime-validated venue and original synthetic fixture.
- packages/routing: pure local routing.
- docs/workstreams: durable feature context.
- research, experiments, decisions, datasets: retained evidence/policies.
- scripts: validation helpers. Other modules are added with executable work.

[Development setup](docs/DEVELOPMENT.md) covers devices, native builds and future migrations. The server, TURN Studio and the visitor app are described in [hosting and release](docs/DEPLOYMENT.md) and the [backend status](docs/workstreams/backend-admin/STATUS.md). [E001–E003](experiments/EXPERIMENT_LOG.md) remain proposed physical experiments, independent of static product progress. Read [dataset policy](datasets/README.md) before collection. The [original audit](research/ACCELERATION_AUDIT.md) remains historical evidence.
