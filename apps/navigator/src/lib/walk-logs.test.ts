import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BleTraceRecord } from '@turn/positioning-core';
import type { LivePositioning } from '@turn/positioning-runtime';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-file-system', () => ({
  Directory: class {},
  File: class {},
  Paths: {},
}));

/** A web localStorage stand-in whose stored items are its own enumerable keys. */
function fakeStorage() {
  const store: Record<string, string> = {};
  Object.defineProperties(store, {
    getItem: { value: (k: string) => (k in store ? store[k] : null) },
    setItem: {
      value: (k: string, v: string) => {
        store[k] = String(v);
      },
    },
    removeItem: {
      value: (k: string) => {
        delete store[k];
      },
    },
  });
  return store;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
function trace(sessionId: string, pressure = true): BleTraceRecord {
  return {
    kind: 'ble-trace',
    schemaVersion: 1,
    sessionId,
    detectorRevision: 'ble-proximity-v1',
    mode: 'assist',
    startedAt: '2026-12-01T09:00:00.000Z',
    platform: 'android',
    placements: {
      schemaVersion: 1,
      venueId: 'demo',
      venueRevision: '1',
      deviceProfile: 'venue-layout',
      beacons: [],
    },
    config: {
      windowSeconds: 2,
      minSamples: 3,
      nearDeltaDb: 8,
      marginDb: 6,
      holdSeconds: 1,
      releaseDeltaDb: 14,
    },
    samples: [],
    events: [],
    droppedSamples: 0,
    floorId: 'ground',
    ...(pressure ? { pressure: [{ t: 0.5, pressureHPa: 950 }] } : {}),
  };
}
async function load(paired = true) {
  vi.resetModules();
  vi.stubEnv(
    'EXPO_PUBLIC_TEST_INBOX_URL',
    paired ? 'http://inbox.test:8083' : '',
  );
  vi.stubEnv('EXPO_PUBLIC_TEST_INBOX_TOKEN', paired ? 'a'.repeat(64) : '');
  return import('./walk-logs');
}
beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('routes floor sensing into the live session on the same floor only', async () => {
  const logs = await load();
  const live = () =>
    ({
      recordPressure: vi.fn(),
      recordFloorEvent: vi.fn(),
      recordFloorConfig: vi.fn(),
    }) as unknown as LivePositioning & {
      recordPressure: ReturnType<typeof vi.fn>;
      recordFloorConfig: ReturnType<typeof vi.fn>;
    };
  const first = live();
  logs.attachWalkRecorder(first, 'ground');
  const config = { floorHeight: 3.6 } as never;
  logs.walkLog.floorConfig('ground', config);
  logs.walkLog.pressure('ground', { t: 1, pressureHPa: 950 });
  // A detector run that started on another floor is ending: it must not write into this log.
  logs.walkLog.pressure('level-1', { t: 1.5, pressureHPa: 949.6 });
  expect(first.recordPressure).toHaveBeenCalledTimes(1);
  expect(first.recordFloorConfig).toHaveBeenCalledWith(config);
  // The live session restarted on the same floor while the detector ran on: settings carry over.
  const second = live();
  logs.attachWalkRecorder(second, 'ground');
  expect(second.recordFloorConfig).toHaveBeenCalledWith(config);
  logs.detachWalkRecorder(first); // not the recorder any more: no effect
  logs.walkLog.pressure('ground', { t: 2, pressureHPa: 950 });
  expect(second.recordPressure).toHaveBeenCalledTimes(1);
  logs.detachWalkRecorder(second);
  logs.walkLog.pressure('ground', { t: 2.5, pressureHPa: 950 });
  expect(second.recordPressure).toHaveBeenCalledTimes(1);
});

it('saves walk logs and sends them oldest first, deleting each only after the receipt', async () => {
  const logs = await load();
  logs.saveWalkLog(trace('ble-trace-1700000000002-b'));
  logs.saveWalkLog(trace('ble-trace-1700000000001-a'));
  logs.saveWalkLog({ ...trace('ble-trace-1700000000003-c', false) }); // recorded nothing
  await tick();
  expect(logs.walkLogCount()).toBe(2);
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as BleTraceRecord;
    return new Response(
      JSON.stringify({
        stored: true,
        duplicate: false,
        sha256: 'f'.repeat(64),
        sessionId: body.sessionId,
      }),
      { status: 200 },
    );
  });
  vi.stubGlobal('fetch', fetch);
  const progress: [number, number][] = [];
  expect(await logs.sendWalkLogs((d, n) => progress.push([d, n]))).toBe(2);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'http://inbox.test:8083/ble-traces',
    'http://inbox.test:8083/ble-traces',
  ]);
  const [, init] = fetch.mock.calls[0]!;
  expect(JSON.parse(String(init.body)).sessionId).toBe(
    'ble-trace-1700000000001-a',
  );
  expect((init.headers as Record<string, string>).Authorization).toBe(
    `Bearer ${'a'.repeat(64)}`,
  );
  expect(progress.at(-1)).toEqual([2, 2]);
  expect(logs.walkLogCount()).toBe(0);
});

it('keeps the logs when the computer does not confirm them', async () => {
  const logs = await load();
  logs.saveWalkLog(trace('ble-trace-1700000000001-a'));
  await tick();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Pairing expired.' }), {
          status: 401,
        }),
    ),
  );
  await expect(logs.sendWalkLogs()).rejects.toThrow('Pairing expired.');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Network request failed');
    }),
  );
  await expect(logs.sendWalkLogs()).rejects.toThrow(/Cannot reach/);
  expect(logs.walkLogCount()).toBe(1);
});

it('records nothing in a build that is not paired with a computer', async () => {
  const logs = await load(false);
  expect(logs.walkLogsEnabled).toBe(false);
  const live = { recordPressure: vi.fn() } as unknown as LivePositioning;
  logs.attachWalkRecorder(live, 'ground');
  logs.walkLog.pressure('ground', { t: 1, pressureHPa: 950 });
  expect(
    (live as unknown as { recordPressure: ReturnType<typeof vi.fn> })
      .recordPressure,
  ).not.toHaveBeenCalled();
  logs.saveWalkLog(trace('ble-trace-1700000000001-a'));
  await tick();
  expect(logs.walkLogCount()).toBe(0);
});
