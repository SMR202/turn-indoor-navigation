import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { readConfig } from './config';
import { openDb } from './db';
import {
  seed,
  syncPrivateVenues,
  upgradeDemo,
  upgradeDemoOffers,
} from './seed';
import { addSite } from './site';
import { backUp, firstAdmin, removeOldRecords } from './upkeep';

// One process: the API and, when their folders are given, TURN Studio and the visitor web app.
// Settings are in config.ts. Without any, this is the development server of a team computer.
const root = resolve(import.meta.dirname, '../../..');
const config = readConfig(process.env, root);
mkdirSync(config.dataDir, { recursive: true });
const db = openDb(join(config.dataDir, 'turn.db'));
const seeded = config.demoVenue
  ? seed(db, {
      accounts: config.devAuth,
      privateVenuePath: config.privateLan
        ? resolve(root, 'work/private/venue.json')
        : undefined,
    })
  : false;
if (config.privateLan) {
  // Every private venue of this computer: the home plan and any added with `npm run venue:add`.
  const privateDir = resolve(root, 'work/private/venues');
  mkdirSync(privateDir, { recursive: true });
  const buildingsDir = resolve(root, 'work/private/buildings');
  const changes = syncPrivateVenues(db, [
    resolve(root, 'work/private/venue.json'),
    ...readdirSync(privateDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => resolve(privateDir, f)),
    // Buildings made from per-floor exports with `npm run building` (manifests are skipped).
    ...(existsSync(buildingsDir)
      ? readdirSync(buildingsDir)
          .filter(
            (f) =>
              f.endsWith('.json') &&
              !f.endsWith('.manifest.json') &&
              !f.endsWith('.transforms.json'),
          )
          .sort()
          .map((f) => resolve(buildingsDir, f))
      : []),
  ]);
  if (changes.length) console.log(`Private venues: ${changes.join(', ')}`);
}
if (config.demoVenue) {
  if (upgradeDemo(db))
    console.log('Demo venue upgraded to the latest fictional demo map.');
  if (upgradeDemoOffers(db)) console.log('Demo venue: sample offers added.');
}

const lan = config.production
  ? undefined
  : Object.values(networkInterfaces())
      .flat()
      .find(
        (n) =>
          n &&
          n.family === 'IPv4' &&
          !n.internal &&
          /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address),
      )?.address;
const app = createApp(db, {
  lanHost: lan,
  devAuth: config.devAuth,
  includePrivateLan: config.privateLan,
  mapAssetsDir: config.mapAssetsDir,
  publicUrl: config.publicUrl,
  trustedProxies: config.trustedProxies,
});
addSite(app, config);

/** Once a day (checked every hour, and at start): a backup, then the deletions we promise. */
const upkeep = () => {
  try {
    const file = backUp(db, join(config.dataDir, 'backups'));
    if (file) console.log(`Backup written: ${file}`);
    removeOldRecords(db);
  } catch (error) {
    console.error('[upkeep] failed', error);
  }
};
let upkeepTimer: ReturnType<typeof setInterval> | undefined;
if (config.production) {
  upkeep();
  upkeepTimer = setInterval(upkeep, 3600e3);
}

const server = serve(
  { fetch: app.fetch, port: config.port, hostname: '0.0.0.0' },
  (info) => {
    console.log(
      `TURN server on http://localhost:${info.port}${lan ? ` and http://${lan}:${info.port}` : ''}${config.publicUrl ? `, public address ${config.publicUrl}` : ''}${seeded ? ' (seeded)' : ''}`,
    );
    if (config.devAuth)
      console.log(
        'Dev sign-in: ops@turn.local (staff), owner@harbour.demo (owner), editor@harbour.demo (editor), home@turn.local (home)',
      );
    if (config.adminEmail) {
      const token = firstAdmin(db, config.adminEmail, config.adminReset);
      const base = config.publicUrl
        ? `${config.publicUrl}/studio/`
        : 'http://localhost:5173/';
      // The log of a server is read only by the people who run it; the link works once.
      if (token)
        console.log(
          `TURN Operations account: choose its password within 7 days at ${base}#/invite/${token}`,
        );
    }
  },
);

const stop = () => {
  clearInterval(upkeepTimer);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // A phone that keeps its connection open must not hold up a new version.
  setTimeout(() => process.exit(0), 8000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
