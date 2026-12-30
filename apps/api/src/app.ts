import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  importFloorGeoJson,
  mergeFloor,
  parseVenuePackage,
  venuePackageSchema,
  wallCrossings,
  type TurnFloorGeoJson,
  type VenuePackage,
} from '@turn/venue-model';
import { applyVenueEdits } from '@turn/map-scene';
import type { Db } from './db';
import { clientAddress, RateLimiter } from './limits';
import {
  hashPassword,
  newSecret,
  newSetupCode,
  passwordSchema,
  secretHash,
  verifyPassword,
} from './passwords';

const DAY = 864e5;
export const SESSION_DAYS = 30;
export const INVITE_DAYS = 7;
export const SETUP_CODE_MINUTES = 15;
export const SETUP_ACCESS_DAYS = 30;
const from = (ms: number) => new Date(Date.now() + ms).toISOString();

/** A one-time link token with which this person chooses a password; replaces an earlier one. */
export function createInvite(db: Db, userId: string) {
  const token = newSecret();
  db.prepare('DELETE FROM invites WHERE user_id = ?').run(userId);
  db.prepare(
    'INSERT INTO invites (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
  ).run(
    secretHash(token),
    userId,
    from(INVITE_DAYS * DAY),
    new Date().toISOString(),
  );
  return token;
}

/** Venue content that lives beside the geometry: place details, beacon layout, branding. */
export const placeContentSchema = z.object({
  description: z.string().max(600).optional(),
  hours: z.string().max(120).optional(),
  phone: z.string().max(40).optional(),
  url: z.string().max(200).optional(),
  tags: z.array(z.string().max(30)).max(12).optional(),
  accessible: z.boolean().optional(),
  hidden: z.boolean().optional(),
  category: z.string().max(40).optional(),
  name: z.string().min(1).max(80).optional(),
  /** Moved in Studio: where the place really is (floor metres). */
  position: z.object({ x: z.number(), y: z.number() }).optional(),
});
export const roomEditSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  /** Staff only: routes never pass through it. */
  restricted: z.boolean().optional(),
});
export const customPlaceSchema = z.object({
  id: z.string().regex(/^custom-[a-z0-9-]{1,40}$/),
  floorId: z.string(),
  x: z.number(),
  y: z.number(),
  name: z.string().min(1).max(80),
  category: z.string().max(40),
});
/**
 * An offer or tip shown in the app when a visitor is near a place (Plan 005 §11). It is evaluated
 * on the phone: no position is sent anywhere, only anonymous counts come back.
 */
export const offerSchema = z.object({
  id: z.string().regex(/^offer-[a-z0-9-]{1,40}$/),
  title: z.string().min(1).max(60),
  text: z.string().max(160).optional(),
  /** The place it belongs to: the trigger is centred on it and a tap opens it. */
  placeId: z.string().min(1).max(80),
  /** Shown within this walking-position distance of the place (metres). */
  radiusMetres: z.number().min(3).max(60).default(15),
  /** Only after staying in range this long (seconds); 0 shows it on arrival. */
  dwellSeconds: z.number().min(0).max(600).default(0),
  startsAt: z.string().datetime().optional(),
  endsAt: z.string().datetime().optional(),
  /** Local opening window, "HH:MM-HH:MM". */
  hours: z
    .string()
    .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)
    .optional(),
  /** Days of the week it runs (0 = Sunday); all days when empty. */
  days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  /** One visitor sees it at most once in this many minutes. */
  cooldownMinutes: z.number().min(1).max(10080).default(240),
  active: z.boolean().default(true),
});
export type Offer = z.infer<typeof offerSchema>;
export const venueContentSchema = z.object({
  places: z.record(z.string(), placeContentSchema).default({}),
  offers: z.array(offerSchema).max(100).default([]),
  /** Places added in Studio (not in the floor plan). */
  customPlaces: z.array(customPlaceSchema).max(300).default([]),
  rooms: z.record(z.string(), roomEditSchema).default({}),
  beacons: z
    .array(
      z.object({
        tag: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
        floorId: z.string(),
        x: z.number(),
        y: z.number(),
        /** RSSI one metre from the beacon (dBm): a hardware model value until calibrated on site. */
        referenceRssi: z.number().min(-110).max(0).optional(),
        calibratedAt: z.string().datetime().optional(),
        /** A site the Studio planner chose: no beacon mounted there yet. */
        planned: z.boolean().optional(),
      }),
    )
    .max(64)
    .default([]),
  branding: z
    .object({
      accent: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    })
    .default({}),
  /** Visitors get the moving dot. Off until it was measured in the building (Plan 008). */
  livePosition: z.boolean().optional(),
  georeference: z
    .object({
      lat: z.number().min(-85).max(85),
      lon: z.number().min(-180).max(180),
      /** Compass bearing of the map's +y axis, degrees clockwise from true north. */
      bearingDeg: z.number().min(0).max(360),
      /** Magnetic declination at the venue (degrees, east positive), for phone compasses. */
      declinationDeg: z.number().min(-30).max(30).optional(),
      source: z.enum(['studio', 'setup-walk', 'learned']),
      updatedAt: z.string().datetime(),
    })
    .optional(),
});
export type VenueContent = z.infer<typeof venueContentSchema>;
export const georeferenceSchema =
  venueContentSchema.shape.georeference.unwrap();

const eventSchema = z.object({
  venueId: z.string().min(1).max(80),
  type: z.enum([
    'venue_opened',
    'search',
    'place_viewed',
    'route_started',
    'arrived',
    'route_cancelled',
    'search_failed',
    'offer_shown',
    'offer_opened',
    'offer_dismissed',
  ]),
  placeId: z.string().max(80).optional(),
  query: z.string().max(80).optional(),
  session: z.string().min(6).max(64),
  at: z.string().datetime().optional(),
});

type User = {
  id: string;
  email: string;
  name: string;
  role: 'staff' | 'owner' | 'editor';
  org_id: string | null;
};
type Vars = { user: User };
const now = () => new Date().toISOString();
/** Path parameter (always present for the routes that use it). */
const param = (c: Context, name: string) => c.req.param(name) ?? '';
const id = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'venue';

export type ValidationResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: Record<string, number>;
};
/** The publish gate: schema, walk graph never crossing walls, every place reachable. */
export function validatePackage(pkg: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let venue: VenuePackage;
  try {
    venue = parseVenuePackage(pkg);
  } catch (e) {
    return {
      ok: false,
      errors: [
        `Invalid venue package: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`,
      ],
      warnings,
      stats: {},
    };
  }
  const crossing = wallCrossings(venue);
  if (crossing.length)
    errors.push(`${crossing.length} walking connections cross walls.`);
  const adj = new Map<string, string[]>();
  for (const e of venue.edges) {
    adj.set(e.from, [...(adj.get(e.from) ?? []), e.to]);
    if (e.bidirectional) adj.set(e.to, [...(adj.get(e.to) ?? []), e.from]);
  }
  const start = venue.pois[0]?.nodeId;
  const seen = new Set<string>(start ? [start] : []);
  const queue = start ? [start] : [];
  while (queue.length)
    for (const n of adj.get(queue.shift()!) ?? [])
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
  const unreachable = venue.pois.filter((p) => !seen.has(p.nodeId));
  if (unreachable.length)
    errors.push(
      `Unreachable places: ${unreachable.map((p) => p.name).join(', ')}.`,
    );
  if (!venue.pois.length)
    errors.push('A venue needs at least one destination.');
  if (!venue.anchors.length)
    warnings.push('No QR entry points: visitors can still tap their position.');
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      floors: venue.floors.length,
      rooms: venue.floors.reduce((n, f) => n + f.rooms.length, 0),
      places: venue.pois.length,
      doors: venue.floors.reduce((n, f) => n + f.doors.length, 0),
      paths: venue.edges.length,
      entryPoints: venue.anchors.length,
    },
  };
}

export function createApp(
  db: Db,
  options: {
    devAuth?: boolean;
    includePrivateLan?: boolean;
    lanHost?: string;
    /** Folder with the map's glyphs/ and icons/ (packages/map-scene/assets). */
    mapAssetsDir?: string;
    /** Address visitors and staff reach this server at, e.g. https://turn.example. */
    publicUrl?: string;
    /** Proxies of ours in front of this server (their X-Forwarded-For is believed). */
    trustedProxies?: number;
    /** Requests a minute from one address to the public write endpoints. */
    publicWritesPerMinute?: number;
  } = {},
) {
  const app = new Hono<{ Variables: Vars }>();
  app.use(
    '*',
    cors({
      origin: '*',
      allowHeaders: [
        'Authorization',
        'Content-Type',
        'If-None-Match',
        'X-TURN-Setup',
      ],
      exposeHeaders: ['ETag'],
    }),
  );
  // The web apps and venue maps are several megabytes of text.
  app.use('*', compress());
  // Maps are read by apps on other origins (Studio in development, the visitor app's web build).
  app.use('*', secureHeaders({ crossOriginResourcePolicy: 'cross-origin' }));
  const tooLarge = (c: Context) =>
    c.json({ error: 'That is too large to send.' }, 413);
  const smallBody = bodyLimit({ maxSize: 256 * 1024, onError: tooLarge });
  const planBody = bodyLimit({ maxSize: 24 * 1024 * 1024, onError: tooLarge });
  app.use('*', (c, next) =>
    /^\/venues\/[^/]+\/(import|package)$/.test(c.req.path)
      ? planBody(c, next)
      : smallBody(c, next),
  );
  const slowDown = (c: Context, seconds: number) =>
    c.json({ error: 'Too many requests. Wait a little and try again.' }, 429, {
      'Retry-After': String(seconds),
    });
  const address = (c: Context) => clientAddress(c, options.trustedProxies ?? 0);
  const publicWrites = new RateLimiter(
    options.publicWritesPerMinute ?? 120,
    60_000,
  );
  app.use('/public/*', async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'OPTIONS')
      return await next();
    const wait = publicWrites.hit(address(c));
    if (wait) return slowDown(c, wait);
    return await next();
  });
  app.onError((err, c) => {
    if (err instanceof z.ZodError)
      return c.json(
        { error: 'Invalid request', issues: err.issues.slice(0, 5) },
        400,
      );
    // Hono's own errors carry the right status (for example a malformed request body).
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof SyntaxError)
      return c.json({ error: 'The request is not valid JSON.' }, 400);
    // What went wrong inside goes to the log, never to the caller.
    console.error(`[error] ${c.req.method} ${c.req.path}`, err);
    return c.json({ error: 'Something went wrong on the TURN server.' }, 500);
  });
  const one = <T>(sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) =>
    db.prepare(sql).run(...args);

  // ---------- auth ----------
  const auth = async (
    c: Context<{ Variables: Vars }>,
    next: () => Promise<void>,
  ) => {
    const token = c.req.header('Authorization')?.replace(/^Bearer /, '');
    const user = token
      ? one<User>(
          'SELECT u.id, u.email, u.name, u.role, u.org_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?',
          secretHash(token),
          now(),
        )
      : undefined;
    if (!user) return c.json({ error: 'Sign in required' }, 401);
    c.set('user', user);
    await next();
  };
  const canSee = (u: User, orgId: string) =>
    u.role === 'staff' || u.org_id === orgId;
  const venueFor = (c: Context<{ Variables: Vars }>, venueId: string) => {
    const v = one<{
      id: string;
      org_id: string;
      name: string;
      address: string;
      visibility: string;
      content: string;
      created_at: string;
      updated_at: string;
    }>('SELECT * FROM venues WHERE id = ?', venueId);
    if (!v || !canSee(c.get('user'), v.org_id)) return null;
    return v;
  };

  app.get('/health', (c) => {
    one('SELECT 1 AS ok');
    return c.json({
      ok: true,
      service: 'turn-api',
      time: now(),
      lanHost: options.lanHost ?? null,
      devAuth: options.devAuth !== false,
      publicUrl: options.publicUrl ?? null,
    });
  });
  const publicUser = (u: User) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    org_id: u.org_id,
  });
  const startSession = (user: User) => {
    const token = newSecret();
    run(
      'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      secretHash(token),
      user.id,
      now(),
      from(SESSION_DAYS * DAY),
    );
    return { token, user: publicUser(user) };
  };
  // Guessing is slowed per account and per address, so neither one alone gets many tries.
  const triesPerAccount = new RateLimiter(10, 15 * 60_000);
  const triesPerAddress = new RateLimiter(60, 15 * 60_000);
  // Across all addresses. Higher, so that a stranger cannot easily lock a person out.
  const triesPerEmail = new RateLimiter(100, 60 * 60_000);
  app.post('/auth/login', async (c) => {
    const body = z
      .object({ email: z.string().email(), password: z.string().max(200) })
      .parse(await c.req.json());
    const email = body.email.toLowerCase();
    const wait =
      triesPerAddress.hit(address(c)) ??
      triesPerAccount.hit(`${address(c)} ${email}`) ??
      triesPerEmail.hit(email);
    if (wait) return slowDown(c, wait);
    const user = one<User & { password_hash: string | null }>(
      'SELECT * FROM users WHERE email = ?',
      email,
    );
    if (
      !(await verifyPassword(body.password, user?.password_hash ?? null)) ||
      !user
    )
      return c.json({ error: 'Wrong email or password.' }, 401);
    return c.json(startSession(user));
  });
  /** Uses an invitation or reset link: sets the password, ends other sessions and signs in. */
  app.post('/auth/set-password', async (c) => {
    const wait = triesPerAddress.hit(address(c));
    if (wait) return slowDown(c, wait);
    const body = z
      .object({ token: z.string().min(20).max(200), password: passwordSchema })
      .parse(await c.req.json());
    const user = one<User>(
      'SELECT u.* FROM invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = ? AND i.expires_at > ?',
      secretHash(body.token),
      now(),
    );
    if (!user)
      return c.json(
        {
          error:
            'This link was already used or has expired. Ask for a new one.',
        },
        410,
      );
    const hash = await hashPassword(body.password);
    // Taken only now: of two requests with one link, the slower finds it gone.
    const used = run(
      'DELETE FROM invites WHERE token_hash = ?',
      secretHash(body.token),
    );
    if (!used.changes)
      return c.json({ error: 'This link was already used.' }, 410);
    run('UPDATE users SET password_hash = ? WHERE id = ?', hash, user.id);
    run('DELETE FROM sessions WHERE user_id = ?', user.id);
    return c.json(startSession(user));
  });
  app.post('/auth/logout', auth, (c) => {
    const token = c.req.header('Authorization')!.replace(/^Bearer /, '');
    run('DELETE FROM sessions WHERE token = ?', secretHash(token));
    return c.json({ ok: true });
  });
  app.post('/auth/dev-login', async (c) => {
    if (options.devAuth === false)
      return c.json({ error: 'Development sign-in is disabled' }, 403);
    const { email } = z
      .object({ email: z.string().email() })
      .parse(await c.req.json());
    const user = one<User>(
      'SELECT * FROM users WHERE email = ?',
      email.toLowerCase(),
    );
    if (!user) return c.json({ error: 'No account for that email' }, 404);
    return c.json(startSession(user));
  });
  app.get('/me', auth, (c) => {
    const u = c.get('user');
    const orgs =
      u.role === 'staff'
        ? all('SELECT * FROM orgs ORDER BY name')
        : all('SELECT * FROM orgs WHERE id = ?', u.org_id);
    return c.json({ user: u, orgs });
  });

  // ---------- team (owners manage their organisation; staff manage all) ----------
  const canManage = (u: User, orgId: string) =>
    u.role === 'staff' || (u.role === 'owner' && u.org_id === orgId);
  app.get('/orgs/:id/users', auth, (c) => {
    const u = c.get('user');
    if (!canSee(u, param(c, 'id'))) return c.json({ error: 'Not found' }, 404);
    return c.json(
      all(
        'SELECT id, email, name, role, created_at FROM users WHERE org_id = ? ORDER BY role, name',
        param(c, 'id'),
      ),
    );
  });
  app.post('/orgs/:id/users', auth, async (c) => {
    const u = c.get('user');
    const orgId = param(c, 'id');
    if (!canManage(u, orgId))
      return c.json({ error: 'Only owners can add people' }, 403);
    if (!one('SELECT id FROM orgs WHERE id = ?', orgId))
      return c.json({ error: 'Not found' }, 404);
    const body = z
      .object({
        email: z.string().email().max(120),
        name: z.string().min(1).max(80),
        role: z.enum(['owner', 'editor']),
      })
      .parse(await c.req.json());
    const email = body.email.toLowerCase();
    if (one('SELECT id FROM users WHERE email = ?', email))
      return c.json({ error: 'That email already has a TURN account' }, 409);
    const user = {
      id: id('usr'),
      email,
      name: body.name,
      role: body.role,
      org_id: orgId,
      created_at: now(),
    };
    run(
      'INSERT INTO users (id, email, name, role, org_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      user.id,
      user.email,
      user.name,
      user.role,
      user.org_id,
      user.created_at,
    );
    return c.json({ ...user, invite: createInvite(db, user.id) }, 201);
  });
  /** A new link for someone who lost theirs or forgot their password. */
  app.post('/orgs/:id/users/:userId/invite', auth, (c) => {
    const orgId = param(c, 'id');
    if (!canManage(c.get('user'), orgId))
      return c.json({ error: 'Only owners can send links' }, 403);
    const target = one<{ id: string }>(
      'SELECT id FROM users WHERE id = ? AND org_id = ?',
      param(c, 'userId'),
      orgId,
    );
    if (!target) return c.json({ error: 'Not found' }, 404);
    return c.json({ invite: createInvite(db, target.id) }, 201);
  });
  app.delete('/orgs/:id/users/:userId', auth, (c) => {
    const u = c.get('user');
    const orgId = param(c, 'id');
    if (!canManage(u, orgId))
      return c.json({ error: 'Only owners can remove people' }, 403);
    if (param(c, 'userId') === u.id)
      return c.json({ error: 'You cannot remove yourself' }, 409);
    const target = one<{ id: string; role: string }>(
      'SELECT id, role FROM users WHERE id = ? AND org_id = ?',
      param(c, 'userId'),
      orgId,
    );
    if (!target) return c.json({ error: 'Not found' }, 404);
    const owners = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM users WHERE org_id = ? AND role = 'owner'",
      orgId,
    )!.n;
    if (target.role === 'owner' && owners <= 1)
      return c.json({ error: 'An organisation keeps at least one owner' }, 409);
    run('DELETE FROM sessions WHERE user_id = ?', target.id);
    run('DELETE FROM invites WHERE user_id = ?', target.id);
    run('DELETE FROM setup_access WHERE created_by = ?', target.id);
    run('DELETE FROM users WHERE id = ?', target.id);
    return c.json({ removed: target.id });
  });

  // ---------- organisations (staff) ----------
  app.get('/orgs', auth, (c) => {
    const u = c.get('user');
    const rows =
      u.role === 'staff'
        ? all('SELECT * FROM orgs ORDER BY name')
        : all('SELECT * FROM orgs WHERE id = ?', u.org_id);
    return c.json(rows);
  });
  app.post('/orgs', auth, async (c) => {
    if (c.get('user').role !== 'staff')
      return c.json({ error: 'TURN staff only' }, 403);
    const body = z
      .object({
        name: z.string().min(2).max(80),
        plan: z.enum(['pilot', 'standard', 'enterprise']).default('pilot'),
      })
      .parse(await c.req.json());
    const org = {
      id: id('org'),
      name: body.name,
      plan: body.plan,
      created_at: now(),
    };
    run(
      'INSERT INTO orgs (id, name, plan, created_at) VALUES (?, ?, ?, ?)',
      org.id,
      org.name,
      org.plan,
      org.created_at,
    );
    return c.json(org, 201);
  });

  // ---------- venues ----------
  const summary = (v: {
    id: string;
    org_id: string;
    name: string;
    address: string;
    visibility: string;
    content: string;
    created_at: string;
    updated_at: string;
  }) => {
    const published = one<{
      number: number;
      published_at: string;
      package: string;
    }>(
      "SELECT number, published_at, package FROM versions WHERE venue_id = ? AND status = 'published'",
      v.id,
    );
    const draft = one<{ number: number; created_at: string }>(
      "SELECT number, created_at FROM versions WHERE venue_id = ? AND status = 'draft'",
      v.id,
    );
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const pkg = published
      ? (JSON.parse(published.package) as VenuePackage)
      : null;
    const lastWeek = new Date(Date.now() - 7 * 864e5).toISOString();
    const sessions =
      one<{ n: number }>(
        'SELECT COUNT(DISTINCT session) AS n FROM events WHERE venue_id = ? AND at >= ?',
        v.id,
        lastWeek,
      )?.n ?? 0;
    const evalRow = one<{ summary: string; at: string }>(
      'SELECT summary, at FROM eval_results WHERE venue_id = ? ORDER BY at DESC LIMIT 1',
      v.id,
    );
    return {
      id: v.id,
      orgId: v.org_id,
      orgName:
        one<{ name: string }>('SELECT name FROM orgs WHERE id = ?', v.org_id)
          ?.name ?? '',
      name: v.name,
      address: v.address,
      visibility: v.visibility,
      status: published ? 'live' : draft ? 'draft' : 'empty',
      publishedVersion: published?.number ?? null,
      publishedAt: published?.published_at ?? null,
      draftVersion: draft?.number ?? null,
      places: pkg?.pois.length ?? 0,
      floors: pkg?.floors.length ?? 0,
      beacons: content.beacons.length,
      sessions7d: sessions,
      quality: evalRow
        ? { ...JSON.parse(evalRow.summary), at: evalRow.at }
        : null,
      updatedAt: v.updated_at,
    };
  };
  app.get('/venues', auth, (c) => {
    const u = c.get('user');
    const org = c.req.query('org');
    const rows = all<Parameters<typeof summary>[0]>(
      'SELECT * FROM venues ORDER BY updated_at DESC',
    ).filter((v) => canSee(u, v.org_id) && (!org || v.org_id === org));
    return c.json(rows.map(summary));
  });
  app.post('/venues', auth, async (c) => {
    const u = c.get('user');
    const body = z
      .object({
        orgId: z.string(),
        name: z.string().min(2).max(80),
        address: z.string().max(160).default(''),
      })
      .parse(await c.req.json());
    if (!canSee(u, body.orgId) || u.role === 'editor')
      return c.json({ error: 'Not allowed' }, 403);
    let vid = slug(body.name);
    while (one('SELECT id FROM venues WHERE id = ?', vid))
      vid = `${slug(body.name)}-${randomBytes(2).toString('hex')}`;
    run(
      'INSERT INTO venues (id, org_id, name, address, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      vid,
      body.orgId,
      body.name,
      body.address,
      now(),
      now(),
    );
    return c.json(summary(one('SELECT * FROM venues WHERE id = ?', vid)!), 201);
  });
  app.get('/venues/:id', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    return v
      ? c.json({
          ...summary(v),
          content: venueContentSchema.parse(JSON.parse(v.content)),
        })
      : c.json({ error: 'Not found' }, 404);
  });
  app.patch('/venues/:id', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const body = z
      .object({
        name: z.string().min(2).max(80).optional(),
        address: z.string().max(160).optional(),
        accent: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .optional(),
        livePosition: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const content = venueContentSchema.parse(JSON.parse(v.content));
    if (body.accent) content.branding.accent = body.accent;
    if (body.livePosition !== undefined)
      content.livePosition = body.livePosition;
    run(
      'UPDATE venues SET name = ?, address = ?, content = ?, updated_at = ? WHERE id = ?',
      body.name ?? v.name,
      body.address ?? v.address,
      JSON.stringify(content),
      now(),
      v.id,
    );
    return c.json(summary(one('SELECT * FROM venues WHERE id = ?', v.id)!));
  });

  // Where the venue sits on Earth and which way is north (ADR-0014); null removes it.
  app.put('/venues/:id/georeference', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const body = georeferenceSchema
      .omit({ updatedAt: true })
      .nullable()
      .parse(await c.req.json());
    const content = venueContentSchema.parse(JSON.parse(v.content));
    content.georeference = body ? { ...body, updatedAt: now() } : undefined;
    run(
      'UPDATE venues SET content = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(content),
      now(),
      v.id,
    );
    return c.json(content.georeference ?? null);
  });

  // ---------- drafts, content, import, publish ----------
  const currentPackage = (venueId: string) =>
    one<{ package: string; number: number; status: string }>(
      "SELECT package, number, status FROM versions WHERE venue_id = ? AND status IN ('draft','published') ORDER BY CASE status WHEN 'draft' THEN 0 ELSE 1 END LIMIT 1",
      venueId,
    );
  const saveDraft = (venueId: string, pkg: unknown, userId: string) => {
    const draft = one<{ id: number }>(
      "SELECT id FROM versions WHERE venue_id = ? AND status = 'draft'",
      venueId,
    );
    const json = JSON.stringify(pkg);
    if (draft)
      run(
        'UPDATE versions SET package = ?, created_at = ?, created_by = ? WHERE id = ?',
        json,
        now(),
        userId,
        draft.id,
      );
    else {
      const max =
        one<{ n: number | null }>(
          'SELECT MAX(number) AS n FROM versions WHERE venue_id = ?',
          venueId,
        )?.n ?? 0;
      run(
        "INSERT INTO versions (venue_id, number, status, package, created_by, created_at) VALUES (?, ?, 'draft', ?, ?, ?)",
        venueId,
        max + 1,
        json,
        userId,
        now(),
      );
    }
    run('UPDATE venues SET updated_at = ? WHERE id = ?', now(), venueId);
  };
  app.get('/venues/:id/package', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const cur = currentPackage(v.id);
    if (!cur) return c.json({ error: 'No map yet. Import a floor plan.' }, 404);
    const pkg = JSON.parse(cur.package);
    return c.json({
      status: cur.status,
      number: cur.number,
      package: pkg,
      validation: validatePackage(pkg),
    });
  });
  app.put('/venues/:id/package', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    // A package made elsewhere (TURN-Mapper) brings its own venue id: here it is this venue's map.
    const sent = z.looseObject({}).parse(await c.req.json());
    const pkg = {
      ...sent,
      venueId: v.id,
      ...(Array.isArray(sent.anchors)
        ? {
            anchors: sent.anchors.map((a: object) => ({
              ...a,
              venueId: v.id,
            })),
          }
        : {}),
    };
    const validation = validatePackage(pkg);
    // Problems with the map are fixed in Studio, but what is no map at all is not kept.
    if (!venuePackageSchema.safeParse(pkg).success)
      return c.json({ error: validation.errors[0], validation }, 422);
    saveDraft(v.id, pkg, c.get('user').id);
    return c.json({ validation });
  });
  app.post('/venues/:id/import', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const body = z
      .object({
        geojson: z.unknown(),
        floorLabel: z.string().max(40).optional(),
        /** Add or replace this floor in the current map; omit to replace the whole map. */
        floorId: z
          .string()
          .regex(/^[a-z0-9-]{1,40}$/)
          .optional(),
        level: z.number().int().min(-10).max(200).optional(),
      })
      .parse(await c.req.json());
    try {
      const { venue: single, report } = importFloorGeoJson(
        body.geojson as TurnFloorGeoJson,
        {
          venueId: v.id,
          name: v.name,
          floorLabel: body.floorLabel,
        },
      );
      const cur = currentPackage(v.id);
      let venue = single;
      let floors = { links: 0, warnings: [] as string[] };
      if (body.floorId) {
        const merged = mergeFloor(
          cur ? (JSON.parse(cur.package) as VenuePackage) : null,
          single,
          {
            floorId: body.floorId,
            label: body.floorLabel ?? body.floorId,
            level: body.level ?? 0,
          },
        );
        venue = merged.venue;
        floors = { links: merged.links, warnings: merged.warnings };
      }
      saveDraft(v.id, venue, c.get('user').id);
      return c.json({
        report: {
          ...report,
          floors: venue.floors.length,
          verticalLinks: floors.links,
          warnings: [...report.warnings, ...floors.warnings],
        },
        validation: validatePackage(venue),
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 422);
    }
  });
  app.patch('/venues/:id/places/:placeId', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const patch = placeContentSchema.parse(await c.req.json());
    const content = venueContentSchema.parse(JSON.parse(v.content));
    // The editor sends the full record, so cleared fields are removed.
    content.places[param(c, 'placeId')] = patch;
    run(
      'UPDATE venues SET content = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(content),
      now(),
      v.id,
    );
    return c.json(content.places[param(c, 'placeId')]);
  });
  const saveContent = (id: string, content: VenueContent) =>
    run(
      'UPDATE venues SET content = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(content),
      now(),
      id,
    );
  app.put('/venues/:id/custom-places/:placeId', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const place = customPlaceSchema.parse({
      ...(await c.req.json()),
      id: param(c, 'placeId'),
    });
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const others = content.customPlaces.filter((p) => p.id !== place.id);
    if (others.length >= 300)
      return c.json({ error: 'Too many added places' }, 422);
    content.customPlaces = [...others, place];
    saveContent(v.id, content);
    return c.json(place);
  });
  app.delete('/venues/:id/custom-places/:placeId', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const id = param(c, 'placeId');
    content.customPlaces = content.customPlaces.filter((p) => p.id !== id);
    delete content.places[id];
    saveContent(v.id, content);
    return c.json({ ok: true });
  });
  app.put('/venues/:id/offers/:offerId', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const offer = offerSchema.parse({
      ...(await c.req.json()),
      id: param(c, 'offerId'),
    });
    if (offer.startsAt && offer.endsAt && offer.endsAt <= offer.startsAt)
      return c.json({ error: 'The offer ends before it starts' }, 422);
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const others = content.offers.filter((o) => o.id !== offer.id);
    if (others.length >= 100) return c.json({ error: 'Too many offers' }, 422);
    content.offers = [...others, offer];
    saveContent(v.id, content);
    return c.json(offer);
  });
  app.delete('/venues/:id/offers/:offerId', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const id = param(c, 'offerId');
    content.offers = content.offers.filter((o) => o.id !== id);
    saveContent(v.id, content);
    return c.json({ ok: true });
  });
  app.patch('/venues/:id/rooms/:roomId', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const edit = roomEditSchema.parse(await c.req.json());
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const id = param(c, 'roomId');
    if (!edit.name && !edit.restricted) delete content.rooms[id];
    else content.rooms[id] = edit;
    saveContent(v.id, content);
    return c.json(content.rooms[id] ?? {});
  });
  app.put('/venues/:id/beacons', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const beacons = venueContentSchema.shape.beacons.parse(await c.req.json());
    const content = venueContentSchema.parse(JSON.parse(v.content));
    content.beacons = beacons;
    run(
      'UPDATE venues SET content = ?, updated_at = ? WHERE id = ?',
      JSON.stringify(content),
      now(),
      v.id,
    );
    return c.json(beacons);
  });
  app.get('/venues/:id/beacons/health', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const content = venueContentSchema.parse(JSON.parse(v.content));
    const dayAgo = new Date(Date.now() - 864e5).toISOString();
    return c.json(
      content.beacons.map((b) => {
        const last = one<{
          rssi: number | null;
          battery: number | null;
          at: string;
        }>(
          'SELECT rssi, battery, at FROM beacon_reports WHERE venue_id = ? AND tag = ? ORDER BY at DESC LIMIT 1',
          v.id,
          b.tag,
        );
        const day = all<{ rssi: number | null }>(
          'SELECT rssi FROM beacon_reports WHERE venue_id = ? AND tag = ? AND at >= ? ORDER BY rssi',
          v.id,
          b.tag,
          dayAgo,
        );
        const rssis = day
          .map((r) => r.rssi)
          .filter((r): r is number => r !== null);
        return {
          ...b,
          lastSeen: last?.at ?? null,
          rssi: last?.rssi ?? null,
          battery: last?.battery ?? null,
          reports24h: day.length,
          medianRssi24h: rssis.length
            ? rssis[Math.floor(rssis.length / 2)]!
            : null,
          status: !last ? 'never' : last.at >= dayAgo ? 'ok' : 'quiet',
        };
      }),
    );
  });
  app.post('/venues/:id/publish', auth, async (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    if (c.get('user').role === 'editor')
      return c.json({ error: 'Only owners can publish' }, 403);
    const { notes } = z
      .object({ notes: z.string().max(400).default('') })
      .parse(await c.req.json().catch(() => ({})));
    let draft = one<{ id: number; package: string; number: number }>(
      "SELECT id, package, number FROM versions WHERE venue_id = ? AND status = 'draft'",
      v.id,
    );
    if (!draft) {
      // Content-only changes (place details, branding) publish as a new version of the same map.
      const live = one<{ package: string; content: string | null }>(
        "SELECT package, content FROM versions WHERE venue_id = ? AND status = 'published'",
        v.id,
      );
      if (!live || live.content === v.content)
        return c.json(
          { error: 'Nothing to publish: no changes since the live version.' },
          409,
        );
      saveDraft(v.id, JSON.parse(live.package), c.get('user').id);
      draft = one<{ id: number; package: string; number: number }>(
        "SELECT id, package, number FROM versions WHERE venue_id = ? AND status = 'draft'",
        v.id,
      );
      if (!draft) return c.json({ error: 'Could not create a version.' }, 500);
    }
    const validation = validatePackage(JSON.parse(draft.package));
    if (!validation.ok)
      return c.json(
        { error: 'Fix validation errors before publishing.', validation },
        422,
      );
    // Studio map edits (moved or added places, staff-only rooms) are checked on the edited map.
    const edited = validatePackage(
      applyVenueEdits(
        JSON.parse(draft.package) as VenuePackage,
        venueContentSchema.parse(JSON.parse(v.content)),
      ),
    );
    validation.warnings.push(
      ...edited.errors
        .filter((e) => !validation.errors.includes(e))
        .map((e) => `With Studio map edits: ${e}`),
    );
    db.exec('BEGIN');
    try {
      run(
        "UPDATE versions SET status = 'archived' WHERE venue_id = ? AND status = 'published'",
        v.id,
      );
      run(
        "UPDATE versions SET status = 'published', published_at = ?, notes = ?, content = ? WHERE id = ?",
        now(),
        notes,
        v.content,
        draft.id,
      );
      run('UPDATE venues SET updated_at = ? WHERE id = ?', now(), v.id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return c.json({ published: draft.number, validation });
  });
  // ---------- phones that set up beacons on site ----------
  // Studio shows a short code; typing it in the visitor app gives that phone the right to place and
  // calibrate this venue's beacons, and nothing else.
  app.post('/venues/:id/setup-codes', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const code = newSetupCode();
    const expiresAt = from(SETUP_CODE_MINUTES * 60_000);
    run(
      'DELETE FROM setup_access WHERE venue_id = ? AND token_hash IS NULL',
      v.id,
    );
    run(
      'INSERT INTO setup_access (id, venue_id, created_by, created_at, code_hash, code_expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      id('set'),
      v.id,
      c.get('user').id,
      now(),
      secretHash(code),
      expiresAt,
    );
    return c.json({ code, expiresAt }, 201);
  });
  app.get('/venues/:id/setup-access', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    return c.json({
      phones: one<{ n: number }>(
        'SELECT COUNT(*) AS n FROM setup_access WHERE venue_id = ? AND token_hash IS NOT NULL AND expires_at > ?',
        v.id,
        now(),
      )!.n,
    });
  });
  app.delete('/venues/:id/setup-access', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    run('DELETE FROM setup_access WHERE venue_id = ?', v.id);
    return c.json({ ok: true });
  });
  app.get('/venues/:id/versions', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    return c.json(
      all<{
        number: number;
        status: string;
        notes: string;
        created_at: string;
        published_at: string | null;
        created_by: string | null;
        package: string;
      }>(
        'SELECT number, status, notes, created_at, published_at, created_by, package FROM versions WHERE venue_id = ? ORDER BY number DESC',
        v.id,
      ).map(({ package: p, ...r }) => {
        const pkg = JSON.parse(p) as VenuePackage;
        return {
          ...r,
          places: pkg.pois.length,
          rooms: pkg.floors.reduce((n, f) => n + f.rooms.length, 0),
        };
      }),
    );
  });

  // ---------- analytics ----------
  app.get('/venues/:id/analytics', auth, (c) => {
    const v = venueFor(c, param(c, 'id'));
    if (!v) return c.json({ error: 'Not found' }, 404);
    const days = Math.min(90, Math.max(1, Number(c.req.query('days') ?? 30)));
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const daily = all<{
      day: string;
      sessions: number;
      routes: number;
      arrivals: number;
    }>(
      `SELECT substr(at, 1, 10) AS day, COUNT(DISTINCT session) AS sessions,
        SUM(type = 'route_started') AS routes, SUM(type = 'arrived') AS arrivals
       FROM events WHERE venue_id = ? AND at >= ? GROUP BY day ORDER BY day`,
      v.id,
      since,
    );
    const topSearches = all<{ query: string; n: number }>(
      "SELECT lower(query) AS query, COUNT(*) AS n FROM events WHERE venue_id = ? AND at >= ? AND type = 'search' AND query IS NOT NULL GROUP BY lower(query) ORDER BY n DESC LIMIT 8",
      v.id,
      since,
    );
    const topDestinations = all<{ placeId: string; n: number }>(
      "SELECT place_id AS placeId, COUNT(*) AS n FROM events WHERE venue_id = ? AND at >= ? AND type = 'route_started' AND place_id IS NOT NULL GROUP BY place_id ORDER BY n DESC LIMIT 8",
      v.id,
      since,
    );
    const totals = one<{
      sessions: number;
      routes: number;
      arrivals: number;
      sample: number;
    }>(
      "SELECT COUNT(DISTINCT session) AS sessions, SUM(type = 'route_started') AS routes, SUM(type = 'arrived') AS arrivals, MAX(sample) AS sample FROM events WHERE venue_id = ? AND at >= ?",
      v.id,
      since,
    ) ?? { sessions: 0, routes: 0, arrivals: 0, sample: 0 };
    // Searches that found nothing: names or aliases the venue is missing.
    const failedSearches = all<{ query: string; n: number }>(
      "SELECT lower(query) AS query, COUNT(*) AS n FROM events WHERE venue_id = ? AND at >= ? AND type = 'search_failed' AND query IS NOT NULL GROUP BY lower(query) ORDER BY n DESC LIMIT 8",
      v.id,
      since,
    );
    // Offer counts only: how often each was shown, opened and dismissed (the id travels as `query`).
    const offers = all<{
      offerId: string;
      shown: number;
      opened: number;
      dismissed: number;
    }>(
      `SELECT query AS offerId, SUM(type = 'offer_shown') AS shown,
        SUM(type = 'offer_opened') AS opened, SUM(type = 'offer_dismissed') AS dismissed
       FROM events WHERE venue_id = ? AND at >= ? AND type LIKE 'offer_%' AND query IS NOT NULL
       GROUP BY query`,
      v.id,
      since,
    );
    return c.json({
      days,
      failedSearches,
      offers,
      sampleData: Boolean(totals.sample),
      totals: {
        sessions: totals.sessions ?? 0,
        routes: totals.routes ?? 0,
        arrivals: totals.arrivals ?? 0,
        completion: totals.routes
          ? (totals.arrivals ?? 0) / totals.routes
          : null,
      },
      daily,
      topSearches,
      topDestinations,
    });
  });

  // ---------- ops (staff) ----------
  app.get('/ops/overview', auth, (c) => {
    if (c.get('user').role !== 'staff')
      return c.json({ error: 'TURN staff only' }, 403);
    const venues = all<Parameters<typeof summary>[0]>(
      'SELECT * FROM venues ORDER BY updated_at DESC',
    ).map(summary);
    const stage = (v: ReturnType<typeof summary>) =>
      v.status === 'live'
        ? v.quality
          ? 'measured'
          : 'live'
        : v.places
          ? 'content'
          : v.draftVersion
            ? 'map'
            : 'created';
    return c.json({
      orgs: one<{ n: number }>('SELECT COUNT(*) AS n FROM orgs')?.n ?? 0,
      venues: venues.length,
      live: venues.filter((v) => v.status === 'live').length,
      sessions7d: venues.reduce((n, v) => n + v.sessions7d, 0),
      pipeline: venues.map((v) => ({ ...v, stage: stage(v) })),
    });
  });
  app.post('/ops/venues/:id/eval', auth, async (c) => {
    if (c.get('user').role !== 'staff')
      return c.json({ error: 'TURN staff only' }, 403);
    const body = z
      .object({
        walks: z.number().int().nonnegative(),
        medianErrorM: z.number().nonnegative().nullable(),
        standingDriftM: z.number().nonnegative().nullable(),
        note: z.string().max(200).default(''),
      })
      .parse(await c.req.json());
    run(
      'INSERT INTO eval_results (venue_id, summary, at) VALUES (?, ?, ?)',
      param(c, 'id'),
      JSON.stringify(body),
      now(),
    );
    return c.json(body, 201);
  });

  // ---------- public (visitor app, no auth) ----------
  const visible = (v: { visibility: string }) =>
    v.visibility === 'public' || options.includePrivateLan === true;
  /** The venues a published map replaces: only ones of its own organisation, whatever it claims. */
  const replacedBy = (pkg: VenuePackage, orgId: string) =>
    (pkg.supersedes ?? []).filter((venueId) => {
      const v = one<{ org_id: string }>(
        'SELECT org_id FROM venues WHERE id = ?',
        venueId,
      );
      return !v || v.org_id === orgId;
    });
  app.get('/public/venues', (c) => {
    const rows = all<{
      id: string;
      name: string;
      address: string;
      org_id: string;
      visibility: string;
      number: number;
      published_at: string;
      package: string;
      content: string;
    }>(
      "SELECT v.id, v.name, v.address, v.org_id, v.visibility, s.number, s.published_at, s.package, s.content FROM venues v JOIN versions s ON s.venue_id = v.id AND s.status = 'published' ORDER BY v.name",
    ).filter(visible);
    // A building made from per-floor exports replaces them in the list (their ids still load).
    const pkgs = new Map(
      rows.map((r) => [r.id, JSON.parse(r.package) as VenuePackage]),
    );
    const replaces = new Map(
      rows.map((r) => [r.id, replacedBy(pkgs.get(r.id)!, r.org_id)]),
    );
    const replaced = new Set([...replaces.values()].flat());
    return c.json(
      rows
        .filter((r) => !replaced.has(r.id))
        .map((r) => {
          const pkg = pkgs.get(r.id)!;
          return {
            id: r.id,
            name: r.name,
            address: r.address,
            organisation:
              one<{ name: string }>(
                'SELECT name FROM orgs WHERE id = ?',
                r.org_id,
              )?.name ?? '',
            version: r.number,
            publishedAt: r.published_at,
            places: pkg.pois.length,
            floors: pkg.floors.length,
            private: r.visibility === 'private-lan',
            ...(replaces.get(r.id)!.length
              ? { supersedes: replaces.get(r.id) }
              : {}),
            accent:
              venueContentSchema.parse(JSON.parse(r.content)).branding.accent ??
              null,
          };
        }),
    );
  });
  app.get('/public/venues/:id', (c) => {
    const row = one<{
      number: number;
      package: string;
      content: string;
      visibility: string;
      name: string;
    }>(
      "SELECT s.number, s.package, s.content, v.visibility, v.name FROM versions s JOIN venues v ON v.id = s.venue_id WHERE s.venue_id = ? AND s.status = 'published'",
      param(c, 'id'),
    );
    if (!row || !visible(row)) return c.json({ error: 'Not found' }, 404);
    // A floor merged into a building: send the app there (its location codes keep their anchors).
    const building = all<{
      id: string;
      org_id: string;
      package: string;
      visibility: string;
    }>(
      "SELECT v.id, v.org_id, s.package, v.visibility FROM venues v JOIN versions s ON s.venue_id = v.id AND s.status = 'published' WHERE s.package LIKE '%\"supersedes\"%'",
    ).find(
      (b) =>
        visible(b) &&
        replacedBy(JSON.parse(b.package) as VenuePackage, b.org_id).includes(
          param(c, 'id'),
        ),
    );
    if (building) return c.json({ movedTo: building.id });
    const body = JSON.stringify({
      version: row.number,
      // The name visitors read is the venue's, not the one the map file came with.
      package: { ...JSON.parse(row.package), name: row.name },
      content: JSON.parse(row.content),
    });
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
    if (c.req.header('If-None-Match') === etag)
      return c.body(null, 304, { ETag: etag });
    return c.body(body, 200, {
      'Content-Type': 'application/json',
      ETag: etag,
      'Cache-Control': 'no-cache',
    });
  });
  app.post('/public/events', async (c) => {
    const events = z
      .array(eventSchema)
      .max(100)
      .parse(await c.req.json());
    const served = new Set(
      [...new Set(events.map((e) => e.venueId))].filter((venueId) => {
        const v = layoutVenue(venueId);
        return v && visible(v);
      }),
    );
    const accepted = events.filter((e) => served.has(e.venueId));
    // A phone sends its events within seconds. A time far from that (a wrong clock, or invented)
    // would count for the wrong day and outlive the time we promise to keep events.
    const received = Date.now();
    const at = (sent?: string) => {
      const t = Date.parse(sent ?? '');
      return t > received - DAY && t <= received
        ? new Date(t).toISOString()
        : new Date(received).toISOString();
    };
    for (const e of accepted)
      run(
        'INSERT INTO events (venue_id, type, place_id, query, session, at) VALUES (?, ?, ?, ?, ?, ?)',
        e.venueId,
        e.type,
        e.placeId ?? null,
        e.query?.trim().slice(0, 80) ?? null,
        e.session,
        at(e.at),
      );
    return c.json({ stored: accepted.length });
  });
  app.post('/public/beacon-reports', async (c) => {
    const reports = z
      .array(
        z.object({
          venueId: z.string().max(80),
          tag: z.string().max(24),
          rssi: z.number().optional(),
          battery: z.number().min(0).max(100).optional(),
        }),
      )
      .max(64)
      .parse(await c.req.json());
    // Keep only reports about beacons in the venue's saved layout.
    const known = new Map<string, Set<string>>();
    const accepted = reports.filter((r) => {
      if (!known.has(r.venueId)) {
        const row = one<{ content: string }>(
          'SELECT content FROM venues WHERE id = ?',
          r.venueId,
        );
        known.set(
          r.venueId,
          new Set(
            row
              ? venueContentSchema
                  .parse(JSON.parse(row.content))
                  .beacons.map((b) => b.tag)
              : [],
          ),
        );
      }
      return known.get(r.venueId)!.has(r.tag);
    });
    for (const r of accepted)
      run(
        'INSERT INTO beacon_reports (venue_id, tag, rssi, battery, at) VALUES (?, ?, ?, ?, ?)',
        r.venueId,
        r.tag,
        r.rssi ?? null,
        r.battery ?? null,
        now(),
      );
    return c.json({ stored: accepted.length });
  });

  /** Whether this phone may change the venue's beacons: any phone on a private LAN venue, else one
   * that was given a setup code in TURN Studio. */
  const maySetUp = (c: Context, venueId: string, visibility: string) => {
    if (visibility === 'private-lan') return true;
    const token = c.req.header('X-TURN-Setup');
    return Boolean(
      token &&
      one(
        'SELECT id FROM setup_access WHERE token_hash = ? AND venue_id = ? AND expires_at > ?',
        secretHash(token),
        venueId,
        now(),
      ),
    );
  };
  const setupTries = new RateLimiter(10, 15 * 60_000);
  app.post('/public/setup', async (c) => {
    const wait = setupTries.hit(address(c));
    if (wait) return slowDown(c, wait);
    const { code } = z
      .object({ code: z.string().min(4).max(20) })
      .parse(await c.req.json());
    const typed = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const token = newSecret();
    const expiresAt = from(SETUP_ACCESS_DAYS * DAY);
    const access = one<{ venue_id: string }>(
      'UPDATE setup_access SET token_hash = ?, expires_at = ?, code_hash = NULL WHERE code_hash = ? AND code_expires_at > ? RETURNING venue_id',
      secretHash(token),
      expiresAt,
      secretHash(typed),
      now(),
    );
    if (!access)
      return c.json(
        {
          error:
            'That code is wrong or has expired. Get a new one in TURN Studio.',
        },
        404,
      );
    return c.json({ token, venueId: access.venue_id, expiresAt });
  });

  // A venue's beacon setup made with phones (visitor app → Beacons): placements and 1 m
  // calibrations shared by every phone. Who may write it: see `maySetUp`.
  const placementSchema = z.object({
    tag: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
    floorId: z.string().max(80).optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    referenceRssi: z.number().min(-110).max(0).optional(),
    calibratedAt: z.string().max(40).optional(),
    label: z.string().max(40).optional(),
    uuid: z.string().max(40).optional(),
    txAt1m: z.number().min(-110).max(20).optional(),
    exponent: z.number().min(1.5).max(4).optional(),
    removed: z.boolean().optional(),
  });
  const layoutSchema = z.object({
    overrides: z
      .record(z.string().max(12), placementSchema.omit({ tag: true }))
      .default({}),
    added: z
      .array(placementSchema.required({ floorId: true, x: true, y: true }))
      .max(64)
      .default([]),
  });
  const layoutVenue = (id: string) =>
    one<{ visibility: string }>(
      "SELECT v.visibility FROM venues v JOIN versions s ON s.venue_id = v.id WHERE v.id = ? AND s.status = 'published'",
      id,
    );
  app.get('/public/venues/:id/beacon-layout', (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    const row = one<{ layout: string; updated_at: string }>(
      'SELECT layout, updated_at FROM beacon_layouts WHERE venue_id = ?',
      param(c, 'id'),
    );
    return c.json(
      row
        ? { layout: JSON.parse(row.layout), updatedAt: row.updated_at }
        : { layout: null, updatedAt: null },
    );
  });
  app.put('/public/venues/:id/beacon-layout', async (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    if (!maySetUp(c, param(c, 'id'), v.visibility))
      return c.json(
        { error: 'This phone needs a setup code from TURN Studio.' },
        403,
      );
    const layout = layoutSchema.parse(await c.req.json());
    const at = now();
    run(
      'INSERT INTO beacon_layouts (venue_id, layout, updated_at) VALUES (?, ?, ?) ON CONFLICT(venue_id) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at',
      param(c, 'id'),
      JSON.stringify(layout),
      at,
    );
    return c.json({ updatedAt: at });
  });

  // Beacon test surveys from phones (private LAN venues): RSSI of every beacon heard while
  // standing at each placed beacon, kept so the setup can be analysed on the computer. Venue radio
  // calibration only: no person, session or movement is recorded.
  const surveySchema = z.object({
    platform: z.string().max(40),
    beacons: z
      .array(
        z.object({
          tag: z.string().max(12),
          x: z.number().finite(),
          y: z.number().finite(),
          label: z.string().max(40).optional(),
        }),
      )
      .max(64),
    spots: z
      .array(
        z.object({
          tag: z.string().max(12),
          at: z.string().max(40),
          seconds: z.number().min(0).max(120),
          readings: z.record(
            z.string().max(12),
            z.object({
              median: z.number().min(-130).max(10),
              count: z.number().int().min(0).max(10000),
            }),
          ),
        }),
      )
      .max(64),
    fit: z
      .object({
        exponent: z.number(),
        references: z.record(z.string().max(12), z.number()),
        rmsDb: z.number(),
        observations: z.number(),
      })
      .nullable(),
  });
  const surveys = new Map<
    string,
    (z.infer<typeof surveySchema> & { at: string })[]
  >();
  app.post('/public/venues/:id/beacon-survey', async (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    if (!maySetUp(c, param(c, 'id'), v.visibility))
      return c.json(
        { error: 'This phone needs a setup code from TURN Studio.' },
        403,
      );
    const s = surveySchema.parse(await c.req.json());
    const list = surveys.get(param(c, 'id')) ?? [];
    list.push({ ...s, at: now() });
    if (list.length > 20) list.shift();
    surveys.set(param(c, 'id'), list);
    console.warn(
      `[beacon-survey] ${param(c, 'id')} ${s.platform}: ${s.spots.length} spots${s.fit ? `, exponent ${s.fit.exponent}, rms ${s.fit.rmsDb.toFixed(1)} dB` : ''}`,
    );
    return c.json({ ok: true });
  });
  app.get('/public/venues/:id/beacon-survey', (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v) || v.visibility !== 'private-lan')
      return c.json({ error: 'Not found' }, 404);
    return c.json(surveys.get(param(c, 'id')) ?? []);
  });

  // "Not here?" answers from phones (private LAN venues): where the walker really was (a room or a
  // point) with the beacon readings at that moment and what TURN had believed. Labelled examples
  // for calibrating the venue; no person, session or path is recorded.
  const feedbackSchema = z.object({
    platform: z.string().max(40),
    kind: z.enum(['room', 'point', 'relocate', 'confirmed']),
    floorId: z.string().max(80),
    room: z.string().max(80).nullable(),
    point: z
      .object({ x: z.number().finite(), y: z.number().finite() })
      .nullable(),
    before: z
      .object({
        x: z.number().finite(),
        y: z.number().finite(),
        sigma: z.number().finite(),
        room: z.string().max(80).nullable(),
      })
      .nullable(),
    readings: z
      .array(
        z.object({
          tag: z.string().max(12),
          rssi: z.number().min(-130).max(10),
        }),
      )
      .max(64),
  });
  app.post('/public/venues/:id/location-feedback', async (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    if (v.visibility !== 'private-lan')
      return c.json({ error: 'Kept for private LAN venues only.' }, 403);
    const f = feedbackSchema.parse(await c.req.json());
    run(
      'INSERT INTO location_feedback (venue_id, record, at) VALUES (?, ?, ?)',
      param(c, 'id'),
      JSON.stringify(f),
      now(),
    );
    console.warn(
      `[location-feedback] ${param(c, 'id')} ${f.platform} ${f.kind}: ${f.room ?? (f.point ? `${f.point.x.toFixed(1)},${f.point.y.toFixed(1)}` : '-')} (TURN had ${f.before?.room ?? '-'}), ${f.readings.length} beacons`,
    );
    return c.json({ ok: true });
  });
  app.get('/public/venues/:id/location-feedback', (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v) || v.visibility !== 'private-lan')
      return c.json({ error: 'Not found' }, 404);
    const rows = all<{ record: string; at: string }>(
      'SELECT record, at FROM location_feedback WHERE venue_id = ? ORDER BY id DESC LIMIT 200',
      param(c, 'id'),
    );
    return c.json(rows.map((r) => ({ at: r.at, ...JSON.parse(r.record) })));
  });

  // Orientation (ADR-0014): the venue's georeference and the map-to-compass offsets phones learned
  // after their filter had fixed the heading, per platform (the two compasses use different zeros).
  const orientationSchema = z.object({
    platform: z.enum(['ios', 'android']),
    /** Venue heading minus the phone's compass yaw (rad). */
    northOffsetRad: z.number().min(-Math.PI).max(Math.PI),
    /** Spread of the filter's heading when learned (rad); only confident values are kept. */
    spreadRad: z.number().min(0).max(Math.PI),
    walkedMetres: z.number().min(0).max(100000),
  });
  app.post('/public/venues/:id/orientation', async (c) => {
    const v = layoutVenue(param(c, 'id'));
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    const o = orientationSchema.parse(await c.req.json());
    if (o.spreadRad > 0.35 || o.walkedMetres < 8)
      return c.json({ stored: false, reason: 'Not confident enough.' });
    run(
      'INSERT INTO orientation_observations (venue_id, platform, offset, spread, walked, at) VALUES (?, ?, ?, ?, ?, ?)',
      param(c, 'id'),
      o.platform,
      o.northOffsetRad,
      o.spreadRad,
      o.walkedMetres,
      now(),
    );
    return c.json({ stored: true });
  });
  app.get('/public/venues/:id/orientation', (c) => {
    const id = param(c, 'id');
    const v = layoutVenue(id);
    if (!v || !visible(v)) return c.json({ error: 'Not found' }, 404);
    // Private LAN venues use staff edits at once; public venues show what was published.
    const row =
      v.visibility === 'private-lan'
        ? one<{ content: string }>(
            'SELECT content FROM venues WHERE id = ?',
            id,
          )
        : one<{ content: string }>(
            "SELECT content FROM versions WHERE venue_id = ? AND status = 'published'",
            id,
          );
    const content = venueContentSchema.safeParse(
      row ? JSON.parse(row.content) : {},
    );
    const learned: Record<string, { northOffsetRad: number; samples: number }> =
      {};
    for (const platform of ['ios', 'android'] as const) {
      const rows = all<{ offset: number; spread: number }>(
        'SELECT offset, spread FROM orientation_observations WHERE venue_id = ? AND platform = ? ORDER BY id DESC LIMIT 40',
        id,
        platform,
      );
      if (!rows.length) continue;
      // Circular mean, weighted by confidence.
      let s = 0;
      let k = 0;
      for (const r of rows) {
        const w = 1 / (0.05 + r.spread);
        s += w * Math.sin(r.offset);
        k += w * Math.cos(r.offset);
      }
      learned[platform] = {
        northOffsetRad: Math.atan2(s, k),
        samples: rows.length,
      };
    }
    return c.json({
      georeference: content.success
        ? (content.data.georeference ?? null)
        : null,
      learned,
    });
  });

  // Device profiles (ADR-0015): what phones of one model learned about themselves on confident
  // walks (stride, RSSI offset). Anonymous: platform and model name only.
  const deviceSchema = z.object({
    platform: z.enum(['ios', 'android']),
    model: z.string().min(1).max(60),
    stepLengthMetres: z.number().min(0.3).max(1.2).optional(),
    rssiOffsetDb: z.number().min(-20).max(20).optional(),
  });
  app.post('/public/device-profiles', async (c) => {
    const d = deviceSchema.parse(await c.req.json());
    if (d.stepLengthMetres === undefined && d.rssiOffsetDb === undefined)
      return c.json({ stored: false });
    run(
      'INSERT INTO device_observations (platform, model, step, offset, at) VALUES (?, ?, ?, ?, ?)',
      d.platform,
      d.model,
      d.stepLengthMetres ?? null,
      d.rssiOffsetDb ?? null,
      now(),
    );
    return c.json({ stored: true });
  });
  app.get('/public/device-profiles', (c) => {
    const platform = c.req.query('platform') ?? '';
    const model = c.req.query('model') ?? '';
    const rows = all<{ step: number | null; offset: number | null }>(
      'SELECT step, offset FROM device_observations WHERE platform = ? AND model = ? ORDER BY id DESC LIMIT 60',
      platform,
      model,
    );
    const median = (xs: number[]) => {
      if (!xs.length) return undefined;
      const s = [...xs].sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    };
    const steps = rows.flatMap((r) => (r.step === null ? [] : [r.step]));
    const offsets = rows.flatMap((r) => (r.offset === null ? [] : [r.offset]));
    return c.json(
      rows.length
        ? {
            stepLengthMetres: median(steps),
            rssiOffsetDb: median(offsets),
            samples: rows.length,
          }
        : null,
    );
  });

  // Map labels and icons (ADR-0013), so maps need no outside font or sprite server.
  const glyphStacks = new Set([
    'Inter Regular',
    'Inter SemiBold',
    'Inter Bold',
  ]);
  app.get('/map/glyphs/:stack/:range', (c) => {
    const stack = decodeURIComponent(param(c, 'stack')).split(',')[0]!.trim();
    const range = param(c, 'range');
    const headers = {
      'Content-Type': 'application/x-protobuf',
      'Cache-Control': 'public, max-age=86400',
    };
    if (!options.mapAssetsDir || !glyphStacks.has(stack))
      return c.json({ error: 'Not found' }, 404);
    if (!/^\d{1,5}-\d{1,5}\.pbf$/.test(range))
      return c.json({ error: 'Not found' }, 404);
    const file = join(options.mapAssetsDir, 'glyphs', stack, range);
    // Ranges we do not ship are empty: MapLibre then draws nothing for those characters.
    return c.body(
      existsSync(file) ? new Uint8Array(readFileSync(file)) : new Uint8Array(0),
      200,
      headers,
    );
  });
  app.get('/map/icons/:name', (c) => {
    const name = param(c, 'name');
    if (!options.mapAssetsDir || !/^[a-z0-9-]{1,40}\.png$/.test(name))
      return c.json({ error: 'Not found' }, 404);
    // Icons are drawn at twice their display size (name@2x.png).
    const file = join(
      options.mapAssetsDir,
      'icons',
      name.replace(/\.png$/, '@2x.png'),
    );
    if (!existsSync(file)) return c.json({ error: 'Not found' }, 404);
    return c.body(new Uint8Array(readFileSync(file)), 200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
    });
  });

  // Errors from TURN apps on test phones, so a problem can be read without a cable. The last 50
  // stay in memory and are printed to the server log; they carry no position or venue data.
  const clientErrors: Record<string, string>[] = [];
  app.post('/public/client-errors', async (c) => {
    const e = z
      .object({
        app: z.string().max(40),
        platform: z.string().max(40),
        where: z.string().max(80),
        message: z.string().max(500),
        stack: z.string().max(4000).optional(),
      })
      .parse(await c.req.json());
    clientErrors.push({ at: now(), ...e });
    if (clientErrors.length > 50) clientErrors.shift();
    console.warn(
      `[client-error] ${e.app} ${e.platform} ${e.where}: ${e.message}`,
    );
    return c.json({ ok: true });
  });
  app.get('/client-errors', auth, (c) =>
    c.get('user').role === 'staff'
      ? c.json(clientErrors)
      : c.json({ error: 'TURN staff only' }, 403),
  );

  return app;
}
