// Builds one multi-floor building venue from single-floor exports (for example TURN-Mapper floors):
// aligns the floors, links stairs and lifts across floors, checks routes, and writes a report.
//
//   npm run building -- init <venueId> --floors <prefix> --reference <floor venue id> --name "<name>"
//       writes work/private/buildings/<venueId>.manifest.json from the floors whose id starts with <prefix>
//   npm run building -- <venueId>
//       builds work/private/buildings/<venueId>.json and <venueId>.report.html (Git-ignored)
//
// Source files in work/private/venues are never changed. Restart the TURN API to serve the building.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateRoute } from '@turn/routing';
import {
  buildBuilding,
  parseVenuePackage,
  wallCrossings,
} from '@turn/venue-model';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const venuesDir = resolve(root, 'work/private/venues');
const outDir = resolve(root, 'work/private/buildings');
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
await mkdir(outDir, { recursive: true });

async function loadSources() {
  const out = new Map();
  for (const f of (await readdir(venuesDir)).filter((f) => f.endsWith('.json')))
    try {
      const v = parseVenuePackage(
        JSON.parse(await readFile(join(venuesDir, f), 'utf8')),
      );
      out.set(v.venueId, v);
    } catch {
      // not a venue package
    }
  return out;
}

if (args[0] === 'init') {
  const venueId = args[1];
  const prefix = option('--floors');
  const reference = option('--reference');
  if (!venueId || !prefix || !reference) {
    console.error(
      'Usage: npm run building -- init <venueId> --floors <prefix> --reference <floor venue id> [--name "<name>"]',
    );
    process.exit(1);
  }
  const sources = [...(await loadSources()).values()]
    .filter((v) => v.venueId.startsWith(prefix) && v.floors.length === 1)
    .sort((a, b) => a.floors[0].level - b.floors[0].level);
  const file = join(outDir, `${venueId}.manifest.json`);
  if (existsSync(file)) {
    console.error(`${file} exists; edit it instead.`);
    process.exit(1);
  }
  const manifest = {
    venueId,
    name: option('--name') ?? venueId,
    reference,
    storeyHeightMetres: 3.6,
    floors: sources.map((v) => ({ source: v.venueId })),
    cores: { maxSkippedFloors: 2, exclude: [], add: [] },
  };
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');
  console.log(
    `Wrote ${file} with ${sources.length} floors: ${sources.map((v) => v.venueId).join(', ')}`,
  );
  process.exit(0);
}

const venueId = args[0];
if (!venueId) {
  console.error('Usage: npm run building -- <venueId>   (or: init …)');
  process.exit(1);
}
const manifestFile = join(outDir, `${venueId}.manifest.json`);
if (!existsSync(manifestFile)) {
  console.error(
    `No manifest: ${manifestFile}. Create one with: npm run building -- init …`,
  );
  process.exit(1);
}
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
const all = await loadSources();
const sources = manifest.floors.map((f) => {
  const v = all.get(f.source);
  if (!v)
    throw new Error(
      `Floor export ${f.source} not found in work/private/venues`,
    );
  return v;
});
const t0 = Date.now();
const { venue, report } = buildBuilding(manifest, sources);

// Checks: no edge through a wall; every place reachable from every start point, by any route and
// step-free (a stairs-only floor is reported, not an error).
const problems = [];
const crossings = wallCrossings(venue);
if (crossings.length)
  problems.push(`graph crosses walls: ${crossings.slice(0, 5).join(', ')}`);
const floorOf = new Map(venue.nodes.map((n) => [n.id, n.floorId]));
let ok = 0,
  failed = 0,
  stepFreeOk = 0,
  stepFreeFailed = 0;
const unreachable = [];
const noStepFree = new Map();
for (const anchor of venue.anchors)
  for (const poi of venue.pois) {
    if (calculateRoute(venue, anchor.nodeId, poi.nodeId).status === 'ok') ok++;
    else {
      failed++;
      if (unreachable.length < 12)
        unreachable.push(
          `${anchor.label} → ${poi.name} (${floorOf.get(poi.nodeId)})`,
        );
    }
    if (
      calculateRoute(venue, anchor.nodeId, poi.nodeId, { stepFree: true })
        .status === 'ok'
    )
      stepFreeOk++;
    else {
      stepFreeFailed++;
      const k = `${floorOf.get(anchor.nodeId)} → ${floorOf.get(poi.nodeId)}`;
      noStepFree.set(k, (noStepFree.get(k) ?? 0) + 1);
    }
  }
if (failed)
  problems.push(`${failed} routes not found, e.g. ${unreachable.join('; ')}`);

await writeFile(
  join(outDir, `${venue.venueId}.json`),
  JSON.stringify(venue) + '\n',
);
// Source floor → building frame, for moving beacon layouts and other per-floor data across.
await writeFile(
  join(outDir, `${venue.venueId}.transforms.json`),
  JSON.stringify(
    {
      venueId: venue.venueId,
      revision: venue.revision,
      floors: report.floors.map((f) => ({
        source: f.source,
        floorId: f.floorId,
        ...f.transform,
      })),
    },
    null,
    2,
  ) + '\n',
);
await writeFile(
  join(outDir, `${venue.venueId}.report.html`),
  reportHtml(venue, report, sources, {
    ok,
    failed,
    stepFreeOk,
    stepFreeFailed,
    noStepFree,
    problems,
  }),
);

const pct = (x) => `${Math.round(x * 100)}%`;
console.log(
  `${venue.name}: ${venue.floors.length} floors, ${venue.pois.length} places, built in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
);
for (const f of report.floors)
  console.log(
    `  ${f.floorId.padEnd(6)} level ${String(f.level).padStart(2)}  ${
      f.alignment
        ? `scale ×${f.alignment.transform.scale.toFixed(3)}  rot ${((f.alignment.transform.rotationRad * 180) / Math.PI).toFixed(1)}°  walls ${pct(f.alignment.matchedShare)}  gap ${f.alignment.medianGapMetres.toFixed(2)} m`
        : f.fixedByHand
          ? 'transform set by hand'
          : 'reference'
    }${f.warnings.length ? `  ! ${f.warnings.join('; ')}` : ''}`,
  );
for (const c of report.cores)
  console.log(
    `  ${c.id.padEnd(8)} "${c.label}": ${c.landings.map((l) => l.floorId + (l.inferred ? '?' : '')).join(' → ')}${c.warnings.length ? `  ! ${c.warnings.length} note(s)` : ''}`,
  );
for (const w of report.warnings) console.log(`  ! ${w}`);
console.log(
  `  routes: ${ok} of ${ok + failed} found; step-free ${stepFreeOk} of ${stepFreeOk + stepFreeFailed}`,
);
for (const p of problems) console.log(`  PROBLEM: ${p}`);
console.log(
  `Wrote work/private/buildings/${venue.venueId}.json and .report.html (revision ${venue.revision}).`,
);
process.exit(problems.length ? 1 : 0);

function esc(s) {
  return String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );
}
function reportHtml(venue, report, sources, checks) {
  const W = venue.floors[0].widthMetres,
    H = venue.floors[0].heightMetres;
  const px = 640 / W;
  const sx = (x) => (x * px).toFixed(1),
    sy = (y) => ((H - y) * px).toFixed(1);
  const refFloor = venue.floors.find(
    (f) =>
      f.id ===
      report.floors.find((r) => !r.alignment && !r.fixedByHand)?.floorId,
  );
  const walls = (f, colour, width) =>
    f.walls
      .map(
        (w) =>
          `<line x1="${sx(w.from.x)}" y1="${sy(w.from.y)}" x2="${sx(w.to.x)}" y2="${sy(w.to.y)}" stroke="${colour}" stroke-width="${width}"/>`,
      )
      .join('');
  const floorSvg = (f) => {
    const fr = report.floors.find((r) => r.floorId === f.id);
    const marks = report.cores
      .flatMap((c) =>
        c.landings
          .filter((l) => l.floorId === f.id)
          .map(
            (l) =>
              `<circle cx="${sx(l.point.x)}" cy="${sy(l.point.y)}" r="6" fill="${c.kind === 'lift' ? '#7c3aed' : '#0a7d4f'}" fill-opacity="${l.inferred ? 0.35 : 0.9}" stroke="#fff"/><text x="${+sx(l.point.x) + 8}" y="${+sy(l.point.y) - 6}" font-size="11">${esc(c.id)}${l.inferred ? '?' : ''}</text>`,
          ),
      )
      .join('');
    const loose = report.unlinked
      .filter((u) => u.floorId === f.id)
      .map(
        (u) =>
          `<circle cx="${sx(u.point.x)}" cy="${sy(u.point.y)}" r="6" fill="#d33"/><text x="${+sx(u.point.x) + 8}" y="${+sy(u.point.y) - 6}" font-size="11" fill="#d33">${esc(u.name)}</text>`,
      )
      .join('');
    return `<section><h2>${esc(f.label)} · level ${f.level}${f.elevationMetres !== undefined ? ` · ${f.elevationMetres} m` : ''}</h2>
<p>${fr?.alignment ? `scale ×${fr.alignment.transform.scale.toFixed(3)}, rotation ${((fr.alignment.transform.rotationRad * 180) / Math.PI).toFixed(1)}°, ${Math.round(fr.alignment.matchedShare * 100)}% of walls within 0.5 m of the reference, median gap ${fr.alignment.medianGapMetres.toFixed(2)} m` : fr?.fixedByHand ? 'transform set by hand' : 'reference floor'}</p>
${fr?.warnings.length ? `<p class="warn">${fr.warnings.map(esc).join('<br>')}</p>` : ''}
<svg width="${(W * px).toFixed(0)}" height="${(H * px).toFixed(0)}" viewBox="0 0 ${(W * px).toFixed(0)} ${(H * px).toFixed(0)}">
${refFloor && refFloor.id !== f.id ? `<g opacity="0.5">${walls(refFloor, '#e0a100', 3)}</g>` : ''}${walls(f, '#1f2937', 1.2)}${marks}${loose}</svg></section>`;
  };
  const coreRows = report.cores
    .map(
      (c) =>
        `<tr><td>${esc(c.id)}</td><td>${esc(c.label)}</td><td>${c.landings.map((l) => esc(l.floorId) + (l.inferred ? '?' : '')).join(' → ')}</td><td class="warn">${c.warnings.map(esc).join('<br>')}</td></tr>`,
    )
    .join('');
  const noSF = [...checks.noStepFree]
    .map(([k, n]) => `${esc(k)} (${n})`)
    .join(', ');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(venue.name)} · building report</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#111;max-width:760px}h1{font-size:20px}h2{font-size:16px;margin:24px 0 4px}p{margin:4px 0}.warn{color:#b45309}.bad{color:#b91c1c}table{border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}svg{background:#fafafa;border:1px solid #ddd}</style></head><body>
<h1>${esc(venue.name)}</h1>
<p>Private: built from ${sources.length} TURN-Mapper floor exports on this computer. Revision ${esc(venue.revision)}. Do not share.</p>
<p>Orange: the reference floor's walls. Dark: this floor's walls after alignment. Green: stairs landings; purple: lift landings; faint with "?": inferred landings to confirm on site; red: stairs or lifts that link to nothing.</p>
<h2>Stairs and lifts</h2><table><tr><th>Core</th><th>Name</th><th>Floors</th><th>Notes</th></tr>${coreRows}</table>
${report.warnings.length ? `<p class="warn">${report.warnings.map(esc).join('<br>')}</p>` : ''}
<h2>Routes</h2><p>${checks.ok} of ${checks.ok + checks.failed} start-to-place routes found; step-free ${checks.stepFreeOk} of ${checks.stepFreeOk + checks.stepFreeFailed}.${noSF ? ` No step-free route: ${noSF}.` : ''}</p>
${checks.problems.map((p) => `<p class="bad">${esc(p)}</p>`).join('')}
${[...venue.floors]
  .sort((a, b) => b.level - a.level)
  .map(floorSvg)
  .join('\n')}
</body></html>`;
}
