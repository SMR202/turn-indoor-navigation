import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db';
import { createInvite } from './app';

const DAY = 864e5;
export const KEEP_BACKUPS = 14;
export const EVENT_DAYS = 400;
export const BEACON_REPORT_DAYS = 30;

/** Deletes what the privacy page says is not kept, and sign-ins and links that have ended. */
export function removeOldRecords(db: Db, at = Date.now()) {
  const before = (days: number) => new Date(at - days * DAY).toISOString();
  const now = new Date(at).toISOString();
  db.prepare('DELETE FROM events WHERE at < ?').run(before(EVENT_DAYS));
  db.prepare('DELETE FROM beacon_reports WHERE at < ?').run(
    before(BEACON_REPORT_DAYS),
  );
  db.prepare(
    'DELETE FROM sessions WHERE expires_at IS NULL OR expires_at <= ?',
  ).run(now);
  db.prepare('DELETE FROM invites WHERE expires_at <= ?').run(now);
  db.prepare(
    'DELETE FROM setup_access WHERE (token_hash IS NULL AND code_expires_at <= ?) OR expires_at <= ?',
  ).run(now, now);
}

const backupName = /^turn-\d{4}-\d{2}-\d{2}\.db$/;

/** Writes one copy of the database a day into `dir` and keeps the newest `KEEP_BACKUPS`. */
export function backUp(db: Db, dir: string, at = Date.now()): string | null {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `turn-${new Date(at).toISOString().slice(0, 10)}.db`);
  if (existsSync(file)) return null;
  // Written beside its final name first: a copy cut short must not look like a good one.
  const partial = `${file}.part`;
  if (existsSync(partial)) unlinkSync(partial);
  db.prepare('VACUUM INTO ?').run(partial);
  renameSync(partial, file);
  const copies = readdirSync(dir)
    .filter((f) => backupName.test(f))
    .sort();
  for (const old of copies.slice(0, -KEEP_BACKUPS)) unlinkSync(join(dir, old));
  return file;
}

/**
 * The first TURN staff account. Returns a one-time token to choose its password, or null once the
 * account has one, unless `reset` asks for a new one: staff belong to no organisation, so nobody
 * can send them a link from Studio.
 */
export function firstAdmin(
  db: Db,
  email: string,
  reset = false,
): string | null {
  const found = db
    .prepare('SELECT id, password_hash FROM users WHERE email = ?')
    .get(email) as { id: string; password_hash: string | null } | undefined;
  if (found?.password_hash && !reset) return null;
  const id = found?.id ?? 'usr_admin';
  if (!found)
    db.prepare(
      "INSERT INTO users (id, email, name, role, org_id, created_at) VALUES (?, ?, 'TURN Operations', 'staff', NULL, ?)",
    ).run(id, email, new Date().toISOString());
  return createInvite(db, id);
}
