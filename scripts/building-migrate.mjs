// Moves this computer's beacon layouts from per-floor venues onto the building made from them
// (`npm run building`), so beacons placed on a floor keep working in the building. Dry run unless
// --apply; stop the TURN API first, and the database is backed up before any change.
//
//   npm run building:migrate -- <buildingVenueId> [--apply]
//
// Events, feedback and surveys stay under the old venue ids (history is not rewritten).
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [id, ...rest] = process.argv.slice(2);
const apply = rest.includes('--apply');
if (!id) {
  console.error(
    'Usage: npm run building:migrate -- <buildingVenueId> [--apply]',
  );
  process.exit(1);
}
const tFile = resolve(root, `work/private/buildings/${id}.transforms.json`);
if (!existsSync(tFile)) {
  console.error(`No ${tFile}: run npm run building -- ${id} first.`);
  process.exit(1);
}
const { floors } = JSON.parse(readFileSync(tFile, 'utf8'));
const dbFile = resolve(root, 'work/api-data/turn.db');
const db = new DatabaseSync(dbFile);
if (!db.prepare('SELECT id FROM venues WHERE id = ?').get(id)) {
  console.error(
    `The building ${id} is not in the database yet: start the TURN API once, stop it, then run this.`,
  );
  process.exit(1);
}
const move = (t, p) => {
  const c = Math.cos(t.rotationRad),
    s = Math.sin(t.rotationRad);
  return {
    x: Math.round((t.scale * (c * p.x - s * p.y) + t.tx) * 1000) / 1000,
    y: Math.round((t.scale * (s * p.x + c * p.y) + t.ty) * 1000) / 1000,
  };
};
const read = (venue) => {
  const row = db
    .prepare('SELECT layout FROM beacon_layouts WHERE venue_id = ?')
    .get(venue);
  return row ? JSON.parse(row.layout) : null;
};
const target = read(id) ?? { overrides: {}, added: [] };
target.overrides ??= {};
target.added ??= [];
let moved = 0;
for (const f of floors) {
  const layout = read(f.source);
  if (!layout) continue;
  for (const b of layout.added ?? []) {
    if (target.added.some((x) => x.tag === b.tag)) {
      console.log(
        `  ${b.label ?? b.tag} (${f.source}) is already in ${id}; kept as it is`,
      );
      continue;
    }
    const at = move(f, b);
    target.added.push({ ...b, floorId: b.floorId ?? f.floorId, ...at });
    console.log(
      `  ${b.label ?? b.tag} on ${f.floorId}: (${b.x.toFixed(2)}, ${b.y.toFixed(2)}) → (${at.x}, ${at.y})`,
    );
    moved++;
  }
  for (const [tag, o] of Object.entries(layout.overrides ?? {}))
    if (!(tag in target.overrides)) {
      const next = { ...o };
      if (typeof o.x === 'number' && typeof o.y === 'number')
        Object.assign(next, move(f, o));
      target.overrides[tag] = next;
      moved++;
    }
}
if (!moved) {
  console.log('Nothing to move.');
  process.exit(0);
}
if (!apply) {
  console.log(
    `Dry run: ${moved} beacon entries would move to ${id}. Add --apply to write them.`,
  );
  process.exit(0);
}
const backup = `${dbFile}.before-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
copyFileSync(dbFile, backup);
db.prepare(
  'INSERT INTO beacon_layouts (venue_id, layout, updated_at) VALUES (?, ?, ?) ON CONFLICT(venue_id) DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at',
).run(id, JSON.stringify(target), new Date().toISOString());
console.log(`Moved ${moved} beacon entries to ${id}. Backup: ${backup}`);
