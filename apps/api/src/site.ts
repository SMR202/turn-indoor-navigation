import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { Context, Env, Hono } from 'hono';
import { BEACON_REPORT_DAYS, EVENT_DAYS } from './upkeep';

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.pbf': 'application/x-protobuf',
  '.wasm': 'application/wasm',
};

/** A file inside `dir`, or null: a path that leaves the folder is never followed. */
export function fileIn(dir: string, path: string): string | null {
  let name: string;
  try {
    name = decodeURIComponent(path);
  } catch {
    return null;
  }
  const base = resolve(dir);
  const file = resolve(base, `.${sep}${name}`);
  if (!file.startsWith(base + sep) || name.includes('\0')) return null;
  return existsSync(file) && statSync(file).isFile() ? file : null;
}

function send(c: Context, file: string) {
  // Bundlers put a content hash in these names, so a changed file has a new address.
  const hashed = /[.-][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/.test(file);
  return c.body(new Uint8Array(readFileSync(file)), 200, {
    'Content-Type':
      types[extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Cache-Control':
      extname(file) === '.html'
        ? 'no-cache'
        : hashed
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600',
  });
}

/**
 * The web pages of a hosted TURN server, beside the API on one address: the visitor app at `/`,
 * TURN Studio at `/studio/`, the privacy page, and the files that let the phone app open TURN
 * links. Call it after every API route: the visitor app answers whatever is left.
 */
export function addSite<E extends Env>(
  app: Hono<E>,
  site: {
    webDir?: string;
    studioDir?: string;
    contactEmail?: string;
    android?: { package: string; fingerprints: string[] };
    iosAppId?: string;
  },
) {
  app.get('/.well-known/assetlinks.json', (c) =>
    site.android
      ? c.json([
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: site.android.package,
              sha256_cert_fingerprints: site.android.fingerprints,
            },
          },
        ])
      : c.json({ error: 'Not found' }, 404),
  );
  app.get('/.well-known/apple-app-site-association', (c) =>
    site.iosAppId
      ? c.json({
          applinks: {
            details: [
              { appIDs: [site.iosAppId], components: [{ '/': '/v/*' }] },
            ],
          },
        })
      : c.json({ error: 'Not found' }, 404),
  );
  app.get('/privacy', (c) => c.html(privacyPage(site.contactEmail)));
  const { studioDir, webDir } = site;
  if (studioDir) {
    app.get('/studio', (c) => c.redirect('/studio/'));
    app.get('/studio/*', (c) => {
      const file =
        fileIn(studioDir, c.req.path.slice('/studio/'.length)) ??
        // Studio keeps its place after the #, so any other page is a mistyped address.
        (c.req.path === '/studio/' ? fileIn(studioDir, 'index.html') : null);
      return file ? send(c, file) : c.redirect('/studio/');
    });
  }
  if (webDir)
    app.get('*', (c) => {
      const file = fileIn(webDir, c.req.path.slice(1));
      if (file) return send(c, file);
      // A page of the visitor app opens it; a missing file must not come back as a page.
      const page =
        !extname(c.req.path) && c.req.header('Accept')?.includes('text/html');
      const index = page ? fileIn(webDir, 'index.html') : null;
      return index ? send(c, index) : c.json({ error: 'Not found' }, 404);
    });
}

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (x) => `&#${x.charCodeAt(0)};`);

function privacyPage(contact?: string) {
  const reach = contact
    ? `Write to <a href="mailto:${escape(contact)}">${escape(contact)}</a>.`
    : 'Ask the person who runs this TURN server.';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TURN privacy</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:42rem;margin:0 auto;padding:2.5rem 1.25rem;color:#0b1220;background:#f6f4f0}h1{line-height:1.2}h2{margin-top:2rem;font-size:1.15rem}a{color:#2f4fd0}@media(prefers-color-scheme:dark){body{color:#f2f1ee;background:#0b1220}a{color:#9db0ff}}</style></head>
<body><h1>TURN privacy</h1>
<p>TURN shows you the way inside a building. You do not need an account to use it.</p>
<h2>Your position</h2>
<p>Your phone works out where you are. TURN does not send your position or the path you walk to our server, and it does not follow you when the app is closed.</p>
<p>The one exception is a phone that venue staff use to set up beacons with a setup code. Corrections and beacon tests made on it are sent with the spot they were made at, to improve that venue.</p>
<h2>What the app sends</h2>
<ul>
<li>Usage, unless you switch off "Share anonymous usage" in Settings: the venue you open, what you search for, the places you ask for directions to, whether you arrive, and which offers you see. Each event carries a random number that changes every time the app starts, and no name.</li>
<li>With the same setting: which of the venue's own beacons your phone hears, how strongly, and their battery level, so that the venue can repair them. Together with the time, this tells the venue that a phone was near a beacon, but not whose phone.</li>
<li>To make positioning better on each phone type: your phone's model and what the app measured about its step length, Bluetooth and compass.</li>
<li>When the app fails: the error, where in the app it happened, and your phone's system version.</li>
</ul>
<p>Like every web server, ours sees your internet address while it answers you. It uses it to stop abuse and does not store it.</p>
<h2>Permissions</h2>
<ul>
<li>Camera: only to read TURN codes. No picture is kept or sent.</li>
<li>Bluetooth and, on Android, location: to hear the venue's beacons. Android asks for location because beacons can tell where you are.</li>
<li>Motion: to count your steps.</li>
</ul>
<h2>How long it is kept</h2>
<p>Usage events for up to ${EVENT_DAYS} days and beacon reports for ${BEACON_REPORT_DAYS} days. Backups are kept for up to 14 more days. The venue you visit sees totals made from them. We do not sell this information or use it for advertising outside TURN.</p>
<h2>People who manage venues</h2>
<p>Studio accounts hold a name, a work email address, a role and a password that is stored so that we cannot read it. The owner of your organisation can remove your account.</p>
<h2>Questions, or something you want deleted</h2>
<p>${reach}</p>
</body></html>`;
}
