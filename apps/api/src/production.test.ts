import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoCentre } from '@turn/venue-model';
import { createApp, createInvite } from './app';
import { readConfig } from './config';
import { openDb, type Db } from './db';
import { RateLimiter } from './limits';
import { seed } from './seed';
import { addSite, fileIn } from './site';
import { backUp, firstAdmin, KEEP_BACKUPS, removeOldRecords } from './upkeep';

const PASSWORD = 'correct horse battery';
let db: Db;
let app: ReturnType<typeof createApp>;
const send = (
  path: string,
  body?: unknown,
  options: { token?: string; method?: string; setup?: string } = {},
) =>
  app.request(path, {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      'Content-Type': 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.setup ? { 'X-TURN-Setup': options.setup } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const read = async <T>(r: Response | Promise<Response>) =>
  (await (await r).json()) as T;
/** Signs a seeded person in through an invitation, as production does. */
async function signUp(userId: string) {
  const r = await send('/auth/set-password', {
    token: createInvite(db, userId),
    password: PASSWORD,
  });
  expect(r.status).toBe(200);
  return (await read<{ token: string }>(r)).token;
}
beforeEach(() => {
  db = openDb(':memory:');
  seed(db);
  app = createApp(db, { devAuth: false, includePrivateLan: false });
});

describe('accounts', () => {
  it('signs in with a password only, and signs out', async () => {
    const email = 'owner@harbour.demo';
    expect((await send('/auth/dev-login', { email })).status).toBe(403);
    // No password chosen yet: nothing signs this person in.
    expect(
      (await send('/auth/login', { email, password: PASSWORD })).status,
    ).toBe(401);
    await signUp('usr_owner');
    expect(
      (await send('/auth/login', { email, password: 'wrong password' })).status,
    ).toBe(401);
    const r = await send('/auth/login', {
      email: 'Owner@Harbour.demo',
      password: PASSWORD,
    });
    const { token, user } = await read<{ token: string; user: object }>(r);
    expect(JSON.stringify(user)).not.toContain('scrypt');
    expect((await send('/me', undefined, { token })).status).toBe(200);
    // The database holds neither the token nor the password.
    const stored = JSON.stringify([
      db.prepare('SELECT * FROM sessions').all(),
      db.prepare('SELECT * FROM users').all(),
    ]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(PASSWORD);
    await send('/auth/logout', {}, { token });
    expect((await send('/me', undefined, { token })).status).toBe(401);
  });

  it('ends sessions after their time', async () => {
    const token = await signUp('usr_owner');
    db.prepare('UPDATE sessions SET expires_at = ?').run(
      new Date(Date.now() - 1000).toISOString(),
    );
    expect((await send('/me', undefined, { token })).status).toBe(401);
  });

  it('slows down guessing', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++)
      statuses.push(
        (
          await send('/auth/login', {
            email: 'ops@turn.local',
            password: `guess ${i}`,
          })
        ).status,
      );
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses.slice(10)).toEqual([429, 429]);
    // Ten deliberately slow password hashes: about 4 s on an idle machine.
  }, 30_000);

  it('uses an invitation once, and a reset ends the old sessions', async () => {
    const owner = await signUp('usr_owner');
    const added = await read<{ id: string; invite: string }>(
      send(
        '/orgs/org_harbour/users',
        { email: 'New@harbour.demo', name: 'New Person', role: 'editor' },
        { token: owner },
      ),
    );
    expect(
      (
        await send('/auth/set-password', {
          token: added.invite,
          password: 'short',
        })
      ).status,
    ).toBe(400);
    const joined = await send('/auth/set-password', {
      token: added.invite,
      password: PASSWORD,
    });
    const { token } = await read<{ token: string }>(joined);
    expect(
      (
        await send('/auth/set-password', {
          token: added.invite,
          password: PASSWORD,
        })
      ).status,
    ).toBe(410);
    // An editor cannot make links; an owner can, and using one signs the old devices out.
    expect(
      (await send(`/orgs/org_harbour/users/${added.id}/invite`, {}, { token }))
        .status,
    ).toBe(403);
    const { invite } = await read<{ invite: string }>(
      send(`/orgs/org_harbour/users/${added.id}/invite`, {}, { token: owner }),
    );
    await send('/auth/set-password', {
      token: invite,
      password: 'another long password',
    });
    expect((await send('/me', undefined, { token })).status).toBe(401);
    // An owner cannot reach people of another organisation.
    expect(
      (
        await send(
          '/orgs/org_harbour/users/usr_ops/invite',
          {},
          { token: owner },
        )
      ).status,
    ).toBe(404);
  });
});

describe('phones that set up beacons', () => {
  const layout = { overrides: {}, added: [] };
  const path = '/public/venues/turn-demo-centre/beacon-layout';
  it('lets a phone with a setup code change that venue, until it is revoked', async () => {
    const owner = await signUp('usr_owner');
    expect((await send(path, layout, { method: 'PUT' })).status).toBe(403);
    expect(
      (await send('/venues/turn-demo-centre/setup-codes', {})).status,
    ).toBe(401);
    const { code } = await read<{ code: string }>(
      send('/venues/turn-demo-centre/setup-codes', {}, { token: owner }),
    );
    const typed = `${code.slice(0, 4).toLowerCase()} ${code.slice(4)}`;
    const phone = await read<{ token: string; venueId: string }>(
      send('/public/setup', { code: typed }),
    );
    expect(phone.venueId).toBe('turn-demo-centre');
    expect((await send('/public/setup', { code })).status).toBe(404);
    expect(
      (await send(path, layout, { method: 'PUT', setup: phone.token })).status,
    ).toBe(200);
    // The right is for the one venue, and is not a Studio sign-in.
    db.prepare(
      "INSERT INTO venues SELECT 'other', org_id, name, address, visibility, content, created_at, updated_at FROM venues WHERE id = 'turn-demo-centre'",
    ).run();
    expect(
      (
        await send('/public/venues/other/beacon-layout', layout, {
          method: 'PUT',
          setup: phone.token,
        })
      ).status,
    ).toBeGreaterThanOrEqual(403);
    expect((await send('/me', undefined, { token: phone.token })).status).toBe(
      401,
    );
    await send('/venues/turn-demo-centre/setup-access', undefined, {
      token: owner,
      method: 'DELETE',
    });
    expect(
      (await send(path, layout, { method: 'PUT', setup: phone.token })).status,
    ).toBe(403);
  });
});

describe('a whole building imported from TURN-Mapper', () => {
  it('becomes this venue’s draft, and cannot take over another customer’s venue', async () => {
    const staff = await signUp('usr_ops');
    const org = await read<{ id: string }>(
      send('/orgs', { name: 'Rival', plan: 'pilot' }, { token: staff }),
    );
    const venue = await read<{ id: string }>(
      send(
        '/venues',
        { orgId: org.id, name: 'Rival Mall', address: '' },
        { token: staff },
      ),
    );
    const path = `/venues/${venue.id}/package`;
    const put = (body: unknown) =>
      send(path, body, { token: staff, method: 'PUT' });
    expect(
      (await put({ schemaVersion: 1, floors: [], nodes: [] })).status,
    ).toBe(422);
    expect((await send(path, undefined, { token: staff })).status).toBe(404);
    const saved = await put({
      ...demoCentre,
      venueId: 'made-by-the-mapper',
      supersedes: ['turn-demo-centre'],
    });
    expect(saved.status).toBe(200);
    expect(
      (await send(`/venues/${venue.id}/publish`, {}, { token: staff })).status,
    ).toBe(200);
    const shown = await read<{ package: { venueId: string } }>(
      send(`/public/venues/${venue.id}`),
    );
    expect(shown.package.venueId).toBe(venue.id);
    const theirs = await read<{ movedTo?: string }>(
      send('/public/venues/turn-demo-centre'),
    );
    expect(theirs.movedTo).toBeUndefined();
    const catalog = await read<{ id: string }[]>(send('/public/venues'));
    expect(catalog.map((v) => v.id).sort()).toEqual(
      [venue.id, 'turn-demo-centre'].sort(),
    );
  });
});

describe('a server open to the internet', () => {
  it('answers bad input without details, and logs what broke', async () => {
    const r = await app.request('/auth/login', {
      method: 'POST',
      body: '{broken',
    });
    expect(r.status).toBe(400);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    db.exec('DROP TABLE events');
    const broken = await send('/public/events', [
      {
        venueId: 'turn-demo-centre',
        type: 'venue_opened',
        session: 'abcdefgh',
        at: new Date().toISOString(),
      },
    ]);
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toMatch(/table|events/);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('refuses very large bodies and floods', async () => {
    const big = await send('/public/client-errors', {
      stack: 'x'.repeat(300 * 1024),
    });
    expect(big.status).toBe(413);
    app = createApp(db, { publicWritesPerMinute: 2 });
    const statuses = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await send('/public/setup', { code: 'ABCD' })).status);
    expect(statuses).toEqual([404, 404, 429]);
  });

  it('keeps usage events of its own venues only', async () => {
    const event = {
      type: 'venue_opened',
      session: 'abcdefgh',
      at: new Date().toISOString(),
    };
    const r = await read<{ stored: number }>(
      send('/public/events', [
        { ...event, venueId: 'turn-demo-centre' },
        { ...event, venueId: 'made-up' },
      ]),
    );
    expect(r.stored).toBe(1);
  });

  it('does not believe times that would outlive the retention', async () => {
    const early = Date.now();
    await send('/public/events', [
      {
        venueId: 'turn-demo-centre',
        type: 'venue_opened',
        session: 'future-one',
        at: '2099-01-01T00:00:00.000Z',
      },
    ]);
    const { at } = db
      .prepare("SELECT at FROM events WHERE session = 'future-one'")
      .get() as { at: string };
    expect(Date.parse(at)).toBeGreaterThanOrEqual(early);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
  });

  it('slows guessing at one account from many addresses', async () => {
    app = createApp(db, { devAuth: false, trustedProxies: 1 });
    const from = (i: number) =>
      app.request('/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': `10.0.0.${i}` },
        body: JSON.stringify({ email: 'ops@turn.local', password: 'guess' }),
      });
    // In batches: every try is a slow password check.
    const statuses: number[] = [];
    for (let i = 0; i < 101; i += 20)
      statuses.push(
        ...(
          await Promise.all(
            Array.from({ length: Math.min(20, 101 - i) }, (_, k) =>
              from(i + k),
            ),
          )
        ).map((r) => r.status),
      );
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
  }, 30_000);

  it('counts requests again after the window', () => {
    let t = 0;
    const limit = new RateLimiter(1, 1000, () => t);
    expect(limit.hit('a')).toBeNull();
    expect(limit.hit('a')).toBe(1);
    expect(limit.hit('b')).toBeNull();
    t = 1000;
    expect(limit.hit('a')).toBeNull();
  });
});

describe('live position', () => {
  it('stays off for visitors until the venue switches it on and publishes', async () => {
    const token = await signUp('usr_owner');
    const shown = async () =>
      (
        await read<{ content: { livePosition?: boolean } }>(
          send('/public/venues/turn-demo-centre'),
        )
      ).content.livePosition;
    expect(await shown()).toBeUndefined();
    await send(
      '/venues/turn-demo-centre',
      { livePosition: true },
      { token, method: 'PATCH' },
    );
    expect(await shown()).toBeUndefined();
    await send('/venues/turn-demo-centre/publish', {}, { token });
    expect(await shown()).toBe(true);
  });
});

describe('settings', () => {
  const good = {
    TURN_ENV: 'production',
    TURN_PUBLIC_URL: 'https://turn.example/',
    TURN_CONTACT_EMAIL: 'help@turn.example',
  };
  it('is closed by default in production, and refuses unsafe settings', () => {
    expect(readConfig(good, '/srv')).toMatchObject({
      devAuth: false,
      demoVenue: false,
      privateLan: false,
      publicUrl: 'https://turn.example',
    });
    for (const bad of [
      { TURN_DEV_AUTH: 'on' },
      { TURN_API_PRIVATE_LAN: '1' },
      { TURN_PUBLIC_URL: 'http://turn.example' },
      { TURN_CONTACT_EMAIL: '' },
    ])
      expect(() => readConfig({ ...good, ...bad }, '/srv')).toThrow();
  });
  it('keeps the development server as it was', () => {
    expect(readConfig({ TURN_API_PRIVATE_LAN: '0' }, '/srv')).toMatchObject({
      production: false,
      port: 8090,
      devAuth: true,
      privateLan: false,
    });
  });
});

describe('files and upkeep', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'turn-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('serves the visitor app and Studio beside the API, and nothing outside them', async () => {
    const web = join(dir, 'web');
    const studio = join(dir, 'studio');
    mkdirSync(web);
    mkdirSync(studio);
    writeFileSync(join(web, 'index.html'), 'visitor app');
    writeFileSync(join(studio, 'index.html'), 'studio');
    writeFileSync(join(dir, 'secret.txt'), 'secret');
    addSite(app, {
      webDir: web,
      studioDir: studio,
      contactEmail: 'help@turn.example',
      android: { package: 'com.example.turn', fingerprints: ['AA:BB'] },
    });
    const page = async (path: string) => {
      const r = await app.request(path, { headers: { Accept: 'text/html' } });
      return { status: r.status, text: await r.text() };
    };
    expect(await page('/v/turn-demo-centre?anchor=a')).toEqual({
      status: 200,
      text: 'visitor app',
    });
    expect(await page('/studio/')).toEqual({ status: 200, text: 'studio' });
    expect((await page('/missing.js')).status).toBe(404);
    expect((await page('/public/venues')).text).toContain('turn-demo-centre');
    expect((await page('/privacy')).text).toContain('help@turn.example');
    expect((await page('/.well-known/assetlinks.json')).text).toContain(
      'AA:BB',
    );
    for (const path of [
      '../secret.txt',
      '..%2fsecret.txt',
      '%2e%2e/secret.txt',
      '/../secret.txt',
      '%00',
    ])
      expect(fileIn(web, path)).toBeNull();
  });

  it('writes one backup a day that opens again, and keeps the newest', () => {
    const day = Date.UTC(2026, 11, 1);
    for (let i = 0; i < KEEP_BACKUPS + 3; i++) backUp(db, dir, day + i * 864e5);
    expect(backUp(db, dir, day + (KEEP_BACKUPS + 2) * 864e5)).toBeNull();
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(KEEP_BACKUPS);
    expect(files[0]).toBe('turn-2026-12-04.db');
    const copy = openDb(join(dir, files.at(-1)!));
    expect(copy.prepare('SELECT COUNT(*) AS n FROM venues').get()).toEqual({
      n: 1,
    });
    copy.close();
  });

  it('deletes old records and ended sign-ins', () => {
    const insert = db.prepare(
      "INSERT INTO events (venue_id, type, session, at, sample) VALUES ('v', 'search', 's', ?, 0)",
    );
    insert.run(new Date(Date.now() - 500 * 864e5).toISOString());
    insert.run(new Date().toISOString());
    db.prepare(
      "INSERT INTO sessions (token, user_id, created_at) VALUES ('old', 'usr_ops', '2026-01-01')",
    ).run();
    removeOldRecords(db);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM events WHERE venue_id = 'v'").get(),
    ).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({
      n: 0,
    });
  });

  it('gives the first staff account a link until it has a password', async () => {
    const token = firstAdmin(db, 'admin@turn.example')!;
    expect(
      (await send('/auth/set-password', { token, password: PASSWORD })).status,
    ).toBe(200);
    expect(firstAdmin(db, 'admin@turn.example')).toBeNull();
    // Someone who forgot it, with access to the server's settings, gets a new link.
    expect(firstAdmin(db, 'admin@turn.example', true)).not.toBeNull();
  });
});
