import { beforeEach, describe, expect, it, vi } from 'vitest';
import { demoCentre } from '@turn/venue-model';
import { createApp, validatePackage } from './app';
import { openDb } from './db';
import { seed } from './seed';

let app: ReturnType<typeof createApp>;
const json = (body: unknown, token?: string, method = 'POST') => ({
  method,
  headers: {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  },
  body: JSON.stringify(body),
});
async function login(email: string) {
  const r = await app.request('/auth/dev-login', json({ email }));
  return ((await r.json()) as { token: string }).token;
}
beforeEach(() => {
  const db = openDb(':memory:');
  seed(db);
  app = createApp(db);
});

describe('TURN API', () => {
  it('requires sign-in and scopes venues to the organisation', async () => {
    expect((await app.request('/venues')).status).toBe(401);
    const owner = await login('owner@harbour.demo');
    const venues = (await (
      await app.request('/venues', {
        headers: { Authorization: `Bearer ${owner}` },
      })
    ).json()) as { id: string; status: string; places: number }[];
    expect(venues.map((v) => v.id)).toEqual(['turn-demo-centre']);
    expect(venues[0]!.status).toBe('live');
    expect(venues[0]!.places).toBe(demoCentre.pois.length);
    const ops = await login('ops@turn.local');
    const overview = (await (
      await app.request('/ops/overview', {
        headers: { Authorization: `Bearer ${ops}` },
      })
    ).json()) as { venues: number };
    expect(overview.venues).toBe(1);
    expect(
      (
        await app.request('/ops/overview', {
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(403);
  });
  it('serves the public catalog and package with an ETag', async () => {
    const catalog = (await (await app.request('/public/venues')).json()) as {
      id: string;
    }[];
    expect(catalog.map((v) => v.id)).toEqual(['turn-demo-centre']);
    const r = await app.request('/public/venues/turn-demo-centre');
    expect(r.status).toBe(200);
    const etag = r.headers.get('ETag')!;
    const body = (await r.json()) as {
      version: number;
      package: { pois: unknown[] };
    };
    expect(body.version).toBe(1);
    expect(body.package.pois.length).toBeGreaterThan(5);
    expect(
      (
        await app.request('/public/venues/turn-demo-centre', {
          headers: { 'If-None-Match': etag },
        })
      ).status,
    ).toBe(304);
  });
  it('creates a venue, imports a floor, refuses a broken map and publishes a valid one', async () => {
    const owner = await login('owner@harbour.demo');
    const created = (await (
      await app.request(
        '/venues',
        json({ orgId: 'org_harbour', name: 'Pier Offices' }, owner),
      )
    ).json()) as { id: string };
    const geo = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 3],
                [5, 3],
                [5, 6],
                [0, 6],
              ],
            ],
          },
          properties: { name: 'Studio' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [0, 0],
                [10, 0],
                [10, 3],
                [0, 3],
              ],
            ],
          },
          properties: { kind: 'circulation', name: 'Hall' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [5, 3],
                [10, 3],
                [10, 6],
                [5, 6],
              ],
            ],
          },
          properties: { name: 'Kitchen' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [2.5, 3] },
          properties: { kind: 'door' },
        },
      ],
    };
    const imported = (await (
      await app.request(
        `/venues/${created.id}/import`,
        json({ geojson: geo }, owner),
      )
    ).json()) as { validation: { ok: boolean; errors: string[] } };
    expect(imported.validation.ok).toBe(false); // Kitchen has no door yet
    expect(imported.validation.errors.join(' ')).toMatch(/Unreachable/);
    expect(
      (await app.request(`/venues/${created.id}/publish`, json({}, owner)))
        .status,
    ).toBe(422);
    geo.features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [7.5, 3] },
      properties: { kind: 'door' },
    });
    await app.request(
      `/venues/${created.id}/import`,
      json({ geojson: geo }, owner),
    );
    const published = await app.request(
      `/venues/${created.id}/publish`,
      json({ notes: 'first' }, owner),
    );
    expect(published.status).toBe(200);
    const editor = await login('editor@harbour.demo');
    expect(
      (await app.request(`/venues/${created.id}/publish`, json({}, editor)))
        .status,
    ).toBe(403);
    const versions = (await (
      await app.request(`/venues/${created.id}/versions`, {
        headers: { Authorization: `Bearer ${owner}` },
      })
    ).json()) as { status: string }[];
    expect(versions[0]!.status).toBe('published');
  });
  it('stores anonymous visitor events and aggregates them, flagging sample data', async () => {
    const owner = await login('owner@harbour.demo');
    const r = await app.request(
      '/public/events',
      json([
        {
          venueId: 'turn-demo-centre',
          type: 'search',
          query: 'Coffee',
          session: 'abc123',
        },
      ]),
    );
    expect(((await r.json()) as { stored: number }).stored).toBe(1);
    const a = (await (
      await app.request('/venues/turn-demo-centre/analytics?days=30', {
        headers: { Authorization: `Bearer ${owner}` },
      })
    ).json()) as {
      sampleData: boolean;
      totals: { sessions: number; completion: number };
      topSearches: { query: string }[];
    };
    expect(a.sampleData).toBe(true);
    expect(a.totals.sessions).toBeGreaterThan(100);
    expect(a.totals.completion).toBeGreaterThan(0.5);
    expect(a.topSearches.length).toBeGreaterThan(0);
    expect(
      (
        await app.request(
          '/public/events',
          json([{ venueId: 'x', type: 'hack', session: 'abc123' }]),
        )
      ).status,
    ).toBe(400);
  });
  it('validates packages: the demo passes, a wall-crossing graph fails', () => {
    expect(validatePackage(demoCentre).ok).toBe(true);
    const broken = structuredClone(demoCentre);
    broken.floors[0]!.walls.push({
      from: { x: 9, y: 16 },
      to: { x: 9, y: 20 },
    });
    const v = validatePackage(broken);
    expect(v.ok).toBe(false);
    expect(v.errors[0]).toMatch(/cross walls/);
    expect(validatePackage({ nope: 1 }).ok).toBe(false);
  });
});

describe('content publishing', () => {
  it('publishes place-detail changes as a new version without a map change', async () => {
    const owner = await login('owner@harbour.demo');
    const auth = { Authorization: `Bearer ${owner}` };
    expect(
      (await app.request('/venues/turn-demo-centre/publish', json({}, owner)))
        .status,
    ).toBe(409);
    const patch = await app.request(
      '/venues/turn-demo-centre/places/poi-cafe',
      { ...json({ hours: '08:00–18:00' }, owner), method: 'PATCH' },
    );
    expect(patch.status).toBe(200);
    expect(
      (
        await app.request(
          '/venues/turn-demo-centre/publish',
          json({ notes: 'Café hours' }, owner),
        )
      ).status,
    ).toBe(200);
    const pub = (await (
      await app.request('/public/venues/turn-demo-centre')
    ).json()) as {
      version: number;
      content: { places: Record<string, { hours?: string }> };
    };
    expect(pub.version).toBe(2);
    expect(pub.content.places['poi-cafe']!.hours).toBe('08:00–18:00');
    const versions = (await (
      await app.request('/venues/turn-demo-centre/versions', { headers: auth })
    ).json()) as { status: string }[];
    expect(versions.map((v) => v.status)).toEqual(['published', 'archived']);
  });
});

describe('multi-floor import', () => {
  it('adds a second floor and links the stairs core', async () => {
    const owner = await login('owner@harbour.demo');
    const created = (await (
      await app.request(
        '/venues',
        json({ orgId: 'org_harbour', name: 'Twin Floors' }, owner),
      )
    ).json()) as { id: string };
    const sq = (x0: number, y0: number, x1: number, y1: number) => [
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ],
    ];
    const floor = (shop: string) => ({
      type: 'FeatureCollection',
      turn: { units: 'metres' },
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: sq(0, 0, 20, 4) },
          properties: { kind: 'circulation', name: 'Hall' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: sq(0, 4, 12, 10) },
          properties: { name: shop },
        },
        {
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: sq(12, 4, 20, 10) },
          properties: { kind: 'stairs', name: 'Stairs & Lift' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [6, 4] },
          properties: { kind: 'door' },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16, 4] },
          properties: { kind: 'door' },
        },
      ],
    });
    await app.request(
      `/venues/${created.id}/import`,
      json(
        {
          geojson: floor('Bakery'),
          floorId: 'ground',
          floorLabel: 'Ground',
          level: 0,
        },
        owner,
      ),
    );
    const r = (await (
      await app.request(
        `/venues/${created.id}/import`,
        json(
          {
            geojson: floor('Books'),
            floorId: 'level-1',
            floorLabel: 'Level 1',
            level: 1,
          },
          owner,
        ),
      )
    ).json()) as {
      report: { floors: number; verticalLinks: number };
      validation: { ok: boolean };
    };
    expect(r.report.floors).toBe(2);
    expect(r.report.verticalLinks).toBe(2);
    expect(r.validation.ok).toBe(true);
    expect(
      (await app.request(`/venues/${created.id}/publish`, json({}, owner)))
        .status,
    ).toBe(200);
  });
});

describe('shared beacon layout (phone setup)', () => {
  const layout = {
    overrides: { B1: { referenceRssi: -64 } },
    added: [
      { tag: 'IB0001000A', floorId: 'ground', x: 3, y: 4, label: 'Beacon 1' },
    ],
  };
  it('is shared by every phone for private LAN venues only', async () => {
    const put = (a: typeof app) =>
      a.request(
        '/public/venues/turn-demo-centre/beacon-layout',
        json(layout, undefined, 'PUT'),
      );
    // Public venue: read-only for phones, set up in Studio.
    expect((await put(app)).status).toBe(403);
    const empty = (await (
      await app.request('/public/venues/turn-demo-centre/beacon-layout')
    ).json()) as { layout: unknown };
    expect(empty.layout).toBeNull();
    // A private LAN venue on the LAN server: phones share one layout.
    const db = openDb(':memory:');
    seed(db);
    db.prepare(
      "UPDATE venues SET visibility = 'private-lan' WHERE id = 'turn-demo-centre'",
    ).run();
    expect(
      (
        await createApp(db).request(
          '/public/venues/turn-demo-centre/beacon-layout',
        )
      ).status,
    ).toBe(404); // not served off the LAN
    const lan = createApp(db, { includePrivateLan: true });
    expect((await put(lan)).status).toBe(200);
    const got = (await (
      await lan.request('/public/venues/turn-demo-centre/beacon-layout')
    ).json()) as { layout: typeof layout; updatedAt: string };
    expect(got.layout.added[0]!.tag).toBe('IB0001000A');
    expect(got.layout.overrides.B1!.referenceRssi).toBe(-64);
    expect(got.updatedAt).toBeTruthy();
    expect(
      (
        await lan.request(
          '/public/venues/turn-demo-centre/beacon-layout',
          json(
            { added: [{ tag: 'bad tag!', floorId: 'g', x: 0, y: 0 }] },
            undefined,
            'PUT',
          ),
        )
      ).status,
    ).not.toBe(200);
  });
});

describe('beacon test surveys', () => {
  it('are kept for private LAN venues and readable on the LAN server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const survey = {
      platform: 'ios 26.0',
      beacons: [{ tag: 'IB0001000A', x: 1, y: 2, label: 'Beacon 1' }],
      spots: [
        {
          tag: 'IB0001000A',
          at: '2026-10-21T10:00:00.000Z',
          seconds: 10,
          readings: { IB0001000A: { median: -58, count: 10 } },
        },
      ],
      fit: null,
    };
    const path = '/public/venues/turn-demo-centre/beacon-survey';
    expect((await app.request(path, json(survey))).status).toBe(403);
    const db = openDb(':memory:');
    seed(db);
    db.prepare(
      "UPDATE venues SET visibility = 'private-lan' WHERE id = 'turn-demo-centre'",
    ).run();
    const lan = createApp(db, { includePrivateLan: true });
    expect((await lan.request(path, json(survey))).status).toBe(200);
    const got = (await (await lan.request(path)).json()) as (typeof survey)[];
    expect(got).toHaveLength(1);
    expect(got[0]!.spots[0]!.readings.IB0001000A!.median).toBe(-58);
    expect(
      (await lan.request(path, json({ ...survey, spots: 'x' }))).status,
    ).not.toBe(200);
    warn.mockRestore();
  });
});

describe('location feedback', () => {
  it('keeps "not here" answers for private LAN venues as labelled examples', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const answer = {
      platform: 'ios 26.5',
      kind: 'room',
      floorId: 'ground',
      room: 'Lounge',
      point: { x: 4, y: 12 },
      before: { x: 8, y: 20, sigma: 3.2, room: 'Passage' },
      readings: [{ tag: 'IB00010001', rssi: -63 }],
    };
    const path = '/public/venues/turn-demo-centre/location-feedback';
    expect((await app.request(path, json(answer))).status).toBe(403);
    const db = openDb(':memory:');
    seed(db);
    db.prepare(
      "UPDATE venues SET visibility = 'private-lan' WHERE id = 'turn-demo-centre'",
    ).run();
    const lan = createApp(db, { includePrivateLan: true });
    expect((await lan.request(path, json(answer))).status).toBe(200);
    const got = (await (await lan.request(path)).json()) as (typeof answer & {
      at: string;
    })[];
    expect(got).toHaveLength(1);
    expect(got[0]!.room).toBe('Lounge');
    expect(got[0]!.before!.room).toBe('Passage');
    expect(got[0]!.at).toBeTruthy();
    expect(
      (await lan.request(path, json({ ...answer, kind: 'guess' }))).status,
    ).not.toBe(200);
    warn.mockRestore();
  });
});

describe('client error reports', () => {
  it('keeps the latest phone errors for signed-in staff, size-limited', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = {
      app: 'navigator',
      platform: 'android 34',
      where: 'render',
      message: 'boom',
      stack: 'at Screen',
    };
    expect(
      (await app.request('/public/client-errors', json(report))).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          '/public/client-errors',
          json({ ...report, message: 'x'.repeat(600) }),
        )
      ).status,
    ).not.toBe(200);
    expect((await app.request('/client-errors')).status).toBe(401);
    const owner = await login('owner@harbour.demo');
    expect(
      (
        await app.request('/client-errors', {
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(403);
    const ops = await login('ops@turn.local');
    const list = (await (
      await app.request('/client-errors', {
        headers: { Authorization: `Bearer ${ops}` },
      })
    ).json()) as { message: string }[];
    expect(list.map((e) => e.message)).toEqual(['boom']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('beacon health', () => {
  it('accepts reports for the venue layout only and summarises them', async () => {
    const owner = await login('owner@harbour.demo');
    const auth = { Authorization: `Bearer ${owner}` };
    await app.request('/venues/turn-demo-centre/beacons', {
      ...json(
        [
          { tag: 'B1', floorId: 'ground', x: 10, y: 18, referenceRssi: -59 },
          { tag: 'B2', floorId: 'ground', x: 30, y: 18, referenceRssi: -59 },
        ],
        owner,
      ),
      method: 'PUT',
    });
    const r = await app.request(
      '/public/beacon-reports',
      json([
        { venueId: 'turn-demo-centre', tag: 'B1', rssi: -70 },
        { venueId: 'turn-demo-centre', tag: 'B1', rssi: -66 },
        { venueId: 'turn-demo-centre', tag: 'ZZ', rssi: -60 },
      ]),
    );
    expect(((await r.json()) as { stored: number }).stored).toBe(2);
    const h = (await (
      await app.request('/venues/turn-demo-centre/beacons/health', {
        headers: auth,
      })
    ).json()) as {
      tag: string;
      status: string;
      reports24h: number;
      medianRssi24h: number | null;
    }[];
    expect(h.find((b) => b.tag === 'B1')).toMatchObject({
      status: 'ok',
      reports24h: 2,
    });
    expect(h.find((b) => b.tag === 'B2')).toMatchObject({
      status: 'never',
      reports24h: 0,
      medianRssi24h: null,
    });
  });
});

describe('team', () => {
  it('lets owners add and remove editors, but not editors', async () => {
    const owner = await login('owner@harbour.demo');
    const editor = await login('editor@harbour.demo');
    const add = await app.request(
      '/orgs/org_harbour/users',
      json(
        { email: 'Sam@Harbour.demo', name: 'Sam Lee', role: 'editor' },
        owner,
      ),
    );
    expect(add.status).toBe(201);
    const sam = (await add.json()) as { id: string; email: string };
    expect(sam.email).toBe('sam@harbour.demo');
    expect(
      (
        await app.request(
          '/orgs/org_harbour/users',
          json({ email: 'x@y.z', name: 'X', role: 'editor' }, editor),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          '/orgs/org_harbour/users',
          json(
            { email: 'sam@harbour.demo', name: 'Sam', role: 'editor' },
            owner,
          ),
        )
      ).status,
    ).toBe(409);
    const list = (await (
      await app.request('/orgs/org_harbour/users', {
        headers: { Authorization: `Bearer ${editor}` },
      })
    ).json()) as { email: string }[];
    expect(list.map((u) => u.email)).toContain('sam@harbour.demo');
    expect(
      (
        await app.request(`/orgs/org_harbour/users/${sam.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request('/orgs/org_turn/users', {
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).status,
    ).toBe(404);
  });
});
