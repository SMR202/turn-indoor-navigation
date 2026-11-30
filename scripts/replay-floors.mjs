// Replays the barometer in walk logs through the floor-change detector and prints the replayed
// floor changes next to the floor decisions the phone recorded, so the storey height and
// thresholds can be tuned from real walks (ADR-0017 revisit trigger, Plan 006). Read-only.
//
//   npm run replay:floors                                every walk log with pressure in work/test-inbox
//   npm run replay:floors -- --file work/test-inbox/<sha256>.json   (repeatable)
//   npm run replay:floors -- --since 2026-12-01          logs received since then
//   npm run replay:floors -- --set threshold=0.5 --set floorHeight=4.2
//   npm run replay:floors -- --sweep threshold=0.5,0.6,0.7 --sweep settleSeconds=1.5,2.5
//   npm run replay:floors -- --quiet                     summaries only, no timelines
//
// Without --set the replay uses each log's own detector settings, so it should reproduce the
// phone's barometer changes exactly; a difference means the detector code changed since, or the
// log began while the phone's detector was already running (a beacon layout change mid-walk).
// "phone" rows are what the app recorded; it is not ground truth. Compare with the run sheet.
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_FLOOR_CHANGE,
  bleTraceRecordSchema,
  compareFloorChanges,
  replayFloorChanges,
} from '@turn/positioning-core';

const args = process.argv.slice(2);
const all = (name) =>
  args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const one = (name) => all(name)[0];
const keys = Object.keys(DEFAULT_FLOOR_CHANGE);
function parseSetting(text, list) {
  const [key, value] = text.split('=');
  if (!keys.includes(key))
    throw new Error(
      `Unknown setting "${key}". Use one of: ${keys.join(', ')}.`,
    );
  const values = (value ?? '').split(',').map(Number);
  if (!values.length || values.some((v) => !Number.isFinite(v)))
    throw new Error(`"${text}" needs numbers, for example ${key}=0.6.`);
  if (!list && values.length > 1)
    throw new Error(`--set takes one value; use --sweep for ${text}.`);
  return [key, values];
}
const overrides = Object.fromEntries(
  all('--set').map((s) => {
    const [k, v] = parseSetting(s, false);
    return [k, v[0]];
  }),
);
const sweep = all('--sweep').map((s) => parseSetting(s, true));
const quiet = args.includes('--quiet');
const since = one('--since') ? Date.parse(one('--since')) : 0;
const dir = one('--dir') ?? 'work/test-inbox';

const files = all('--file').length
  ? all('--file')
  : fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => path.join(dir, f))
        .filter((f) => fs.statSync(f).mtimeMs >= since)
    : [];
const traces = [];
let withoutPressure = 0;
for (const file of files) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  if (raw.kind !== 'ble-trace') continue;
  const parsed = bleTraceRecordSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn(`${path.basename(file)}: not a valid walk log, skipped.`);
    continue;
  }
  if (!parsed.data.pressure?.length) {
    withoutPressure++;
    continue;
  }
  traces.push({ file: path.basename(file), trace: parsed.data });
}
traces.sort((a, b) => a.trace.startedAt.localeCompare(b.trace.startedAt));
if (!traces.length) {
  console.log(
    `No walk logs with pressure found${withoutPressure ? ` (${withoutPressure} without pressure)` : ''}. ` +
      'On the phone: Settings → Walk logs (test build) → Send walk logs, with npm run demo running.',
  );
  process.exit(0);
}

const fixed = (v, n = 2) => (v === undefined || v === null ? '' : v.toFixed(n));
const signed = (v) => (v === undefined ? '' : v > 0 ? `+${v}` : String(v));
const row = (cells) =>
  '  ' +
  [
    [cells.t, 8],
    [cells.source, 7],
    [cells.kind, 10],
    [cells.floors, 7],
    [cells.delta, 7],
    [cells.via, 9],
    [cells.conf, 6],
    [cells.floor, 14],
    [cells.note ?? '', 0],
  ]
    .map(([text, width], i) =>
      i === 0 ? String(text).padStart(width) : String(text).padEnd(width),
    )
    .join(' ');

function report({ file, trace }) {
  const settings = { ...DEFAULT_FLOOR_CHANGE, ...trace.floorConfig };
  const replayed = replayFloorChanges(trace, overrides);
  const cmp = compareFloorChanges(replayed, trace.floorEvents);
  const pressure = trace.pressure;
  const seconds = pressure.at(-1).t - pressure[0].t;
  const changed = Object.entries(overrides)
    .map(([k, v]) => `${k} ${settings[k]} → ${v}`)
    .join(', ');
  console.log(
    `\n== ${file.slice(0, 10)} ${trace.startedAt} ${trace.platform} floor=${trace.floorId ?? '?'} ` +
      `${pressure.length} pressure samples over ${Math.round(seconds)} s` +
      `${trace.floorConfig ? '' : ' (no recorded settings: defaults)'}${changed ? `; ${changed}` : ''}`,
  );
  if (!quiet) {
    const lines = [
      ...(trace.floorEvents ?? []).map((e) => ({
        t: e.t,
        order: 0,
        cells: {
          t: fixed(e.t, 1),
          source: 'phone',
          kind: e.kind,
          floors: signed(e.floors),
          delta: fixed(e.deltaMetres),
          via: e.via ?? '',
          conf: fixed(e.confidence ?? e.probability),
          floor: e.floorId,
          note: e.switched ? 'map switched' : '',
        },
      })),
      ...replayed.map((e) => {
        const m = cmp.matched.find((x) => x.replayed === e);
        return {
          t: e.t,
          order: 1,
          cells: {
            t: fixed(e.t, 1),
            source: 'replay',
            kind: 'barometer',
            floors: signed(e.floors),
            delta: fixed(e.deltaMetres),
            via: e.via,
            conf: fixed(e.confidence),
            floor: '',
            note: m
              ? m.recorded.t === e.t && m.recorded.deltaMetres === e.deltaMetres
                ? '= phone'
                : `≈ phone at ${fixed(m.recorded.t, 1)} s`
              : 'not on phone',
          },
        };
      }),
    ].sort((a, b) => a.t - b.t || a.order - b.order);
    if (lines.length) {
      console.log(
        row({
          t: 't (s)',
          source: 'source',
          kind: 'kind',
          floors: 'floors',
          delta: 'Δ m',
          via: 'via',
          conf: 'conf',
          floor: 'floor',
          note: '',
        }),
      );
      for (const l of lines) console.log(row(l.cells));
    }
    for (const m of cmp.missing)
      console.log(
        `  phone change at ${fixed(m.t, 1)} s (${signed(m.floors)}) not found by the replay`,
      );
  }
  const recorded = (trace.floorEvents ?? []).filter(
    (e) => e.kind === 'barometer',
  ).length;
  const same =
    !Object.keys(overrides).length &&
    !cmp.extra.length &&
    !cmp.missing.length &&
    cmp.matched.every(
      (m) =>
        m.recorded.t === m.replayed.t &&
        m.recorded.deltaMetres === m.replayed.deltaMetres,
    );
  console.log(
    `  replay: ${replayed.length} change${replayed.length === 1 ? '' : 's'}; ` +
      `phone recorded ${recorded}; matched ${cmp.matched.length}, extra ${cmp.extra.length}, missing ${cmp.missing.length}` +
      (same ? ' (reproduces the phone exactly)' : ''),
  );
}

if (!sweep.length) {
  for (const t of traces) report(t);
} else {
  // Every combination of the swept values, on top of --set and each log's own settings.
  let combos = [{}];
  for (const [key, values] of sweep)
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  const rows = combos.map((combo) => {
    let changes = 0,
      up = 0,
      down = 0,
      storeys = 0,
      matched = 0,
      extra = 0,
      missing = 0;
    for (const { trace } of traces) {
      const replayed = replayFloorChanges(trace, { ...overrides, ...combo });
      const cmp = compareFloorChanges(replayed, trace.floorEvents);
      changes += replayed.length;
      up += replayed.filter((e) => e.floors > 0).length;
      down += replayed.filter((e) => e.floors < 0).length;
      storeys += replayed.reduce((n, e) => n + Math.abs(e.floors), 0);
      matched += cmp.matched.length;
      extra += cmp.extra.length;
      missing += cmp.missing.length;
    }
    return {
      ...combo,
      changes,
      up,
      down,
      storeys,
      matchedPhone: matched,
      extraVsPhone: extra,
      missingVsPhone: missing,
    };
  });
  console.log(
    `Sweep over ${traces.length} walk log${traces.length === 1 ? '' : 's'} with pressure` +
      `${Object.keys(overrides).length ? ` and ${JSON.stringify(overrides)}` : ''}:`,
  );
  console.table(rows);
  console.log(
    'Phone columns compare with what the phone decided, not with the truth: score against the Plan 006 run sheet.',
  );
}
if (withoutPressure)
  console.log(`(${withoutPressure} walk logs without pressure were skipped.)`);
