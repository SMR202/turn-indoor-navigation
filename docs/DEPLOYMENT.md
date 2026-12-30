# Hosting TURN and releasing the visitor app

One server process holds everything a customer needs: the API, TURN Studio at `/studio/` and the visitor web app at `/`. Its data is one SQLite database in one folder ([ADR-0021](../decisions/0021-one-hosted-server.md)).

FACT (2026-12-30): the server build was exercised locally in a browser. It has not been hosted anywhere yet.

## Server settings

| Variable                                           | Meaning                                                                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TURN_ENV`                                         | `production` for the hosted server (the Docker image sets it). It turns off sign-in without a password, demo accounts and private venues.          |
| `TURN_PUBLIC_URL`                                  | Required. The https address people open. QR codes and invitation links use it, so choose the final domain before printing any code.                |
| `TURN_CONTACT_EMAIL`                               | Required. Shown on `/privacy`.                                                                                                                     |
| `TURN_ADMIN_EMAIL`                                 | The first TURN Operations account. At the first start the server log shows a link to choose its password; it works once and ends after 7 days.     |
| `TURN_ADMIN_RESET`                                 | `on` shows a new password link for that account at the next start, for a forgotten password. Unset it afterwards.                                  |
| `TURN_TRUSTED_PROXIES`                             | How many proxies of the host stand in front (1 on Fly.io). Wrong values make the request limits count the proxy, or let callers invent an address. |
| `TURN_DEMO_VENUE`                                  | `on` adds the fictional TURN Demo Centre, without its demo accounts.                                                                               |
| `TURN_ANDROID_PACKAGE`, `TURN_ANDROID_CERT_SHA256` | The app's id and the SHA-256 of its signing key (Play Console, App signing), so that QR links open the app.                                        |
| `TURN_IOS_APP_ID`                                  | Team id and bundle id, such as `ABCDE12345.com.turnindoor.app`, for the same on iPhones.                                                           |
| `TURN_DATA_DIR`                                    | Folder of the database and `backups/` (`/data` in the image).                                                                                      |

Unsafe combinations stop the server with a message, for example passwordless sign-in in production.

## First deployment on Fly.io

This creates paid resources in the owner's account: one 512 MB machine and one volume.

```sh
fly apps create turn-indoor        # change `app` in fly.toml if the name is taken
fly volumes create turn_data --size 1 --region sin
fly secrets set TURN_PUBLIC_URL=https://<domain> TURN_CONTACT_EMAIL=<address> TURN_ADMIN_EMAIL=<address>
fly deploy --ha=false              # exactly one machine: the database lives on one volume
fly certs add <domain>
fly logs                           # the link for the first account
```

Any other host works that runs a Docker image with a persistent folder at `/data`. Run one copy only.

## Backups

The server writes a copy of the database into `/data/backups` once a day and keeps 14. They are on the same volume, so they protect against mistakes, not against losing the volume. Fly.io also takes daily volume snapshots. Before real customers depend on TURN, copy a backup to a second place and practise restoring: stop the server, replace `turn.db` with a backup, delete `turn.db-wal` and `turn.db-shm`, start.

## Setting up a customer

1. TURN Ops, **Organisations**: create it. **Team**: add the owner and send them their link.
2. **New venue**, then import the map: `venue.package.json` of a building from TURN-Mapper, or one GeoJSON file per floor.
3. **Places**: descriptions and hours. **Publish**. A published venue is visible to everyone, so publish only maps the venue allows.
4. Print the QR codes from **Publish** and put each entry marker exactly where the map shows it.
5. When beacons are mounted: **Beacons**, **Get a setup code**, and type it into the TURN app under Settings, Venue setup tools.

## Visitor app for the stores

`apps/navigator/app.json` is the development app. `TURN_APP_VARIANT=production` makes the store app (`apps/navigator/app.config.ts`). Its id is `com.turnindoor.app` unless `TURN_APP_ID` says otherwise. PROPOSED: confirm it before the first upload, because a store never lets it change.

```sh
cd apps/navigator
npx eas-cli login
npx eas-cli init                                     # gives the project id: keep it as EAS_PROJECT_ID
npx eas-cli env:create --environment production --name EXPO_PUBLIC_TURN_API --value https://<domain> --visibility plaintext
npx eas-cli build --profile production --platform android
npx eas-cli build --profile production --platform ios
```

The **Android visitor app** workflow builds a release APK on every pull request that touches the app, checks its permissions and native modules, and starts it on an emulator. That APK is for testing only.

Before the first store submission: privacy address `https://<domain>/privacy`, the Data safety and App privacy answers that match it, screenshots, and on Google Play a closed test with 12 people for 14 days if the developer account is a personal one made after 13 November 2023.
