import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { createTestInbox } from './test-inbox';

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of directories.splice(0))
    await rm(dir, { recursive: true, force: true });
});
async function setup(maxBytes?: number, path = '/runs') {
  const directory = await mkdtemp(join(tmpdir(), 'turn-inbox-'));
  directories.push(directory);
  const server = createTestInbox(directory, 'test-secret', maxBytes);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const url = `http://127.0.0.1:${address.port}${path}`;
  return {
    directory,
    post: (body: string, token = 'test-secret') =>
      fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body,
      }),
  };
}
const fixture = {
  schemaVersion: 1,
  algorithm: 'step-yaw-v1',
  sessionId: 'walk-123',
  stepLengthMetres: 0.5,
  metadata: {
    platform: 'synthetic',
    osVersion: 'none',
    timestampBasis: 'native-boot-seconds-minus-session-origin',
    note: '',
  },
  observations: [],
};
it('accepts fingerprint snapshots on their own authenticated endpoint and preserves raw bytes', async () => {
  const { directory, post } = await setup(undefined, '/fingerprints');
  const record = {
    kind: 'fingerprint',
    schemaVersion: 1,
    sessionId: 'fingerprint-test',
    survey: {
      schemaVersion: 1,
      revision: 'station-fingerprint-v1',
      venueId: 'demo',
      venueRevision: '1',
      deviceProfile: 'phone-profile',
      stations: [],
    },
  };
  const bytes = JSON.stringify(record);
  expect((await post(bytes, 'wrong')).status).toBe(401);
  const receipt = await (await post(bytes)).json();
  expect(receipt.sessionId).toBe(record.sessionId);
  expect(
    await readFile(join(directory, `${receipt.sha256}.json`), 'utf8'),
  ).toBe(bytes);
  expect((await post(JSON.stringify(fixture))).status).toBe(400);
  expect(
    (await post(JSON.stringify({ ...record, actualAnchorId: 'missing' })))
      .status,
  ).toBe(400);
});
it('authenticates, preserves exact bytes by hash, deduplicates and retains revised runs', async () => {
  const { directory, post } = await setup();
  const bytes = JSON.stringify(fixture, null, 2);
  expect((await post(bytes, 'wrong')).status).toBe(401);
  const first = await (await post(bytes)).json();
  expect(first.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(first.duplicate).toBe(false);
  expect(await readFile(join(directory, `${first.sha256}.json`), 'utf8')).toBe(
    bytes,
  );
  expect((await (await post(bytes)).json()).duplicate).toBe(true);
  expect(
    (
      await post(
        JSON.stringify({
          ...fixture,
          metadata: { ...fixture.metadata, note: 'revised' },
        }),
      )
    ).status,
  ).toBe(200);
  expect(await readdir(directory)).toHaveLength(2);
  expect(
    (
      await post(
        JSON.stringify({ ...fixture, algorithm: 'step-yaw-motion-v2' }),
      )
    ).status,
  ).toBe(200);
  expect(await readdir(directory)).toHaveLength(3);
});
it('rejects malformed and oversized uploads without saving files', async () => {
  const { directory, post } = await setup(1000);
  expect((await post('{')).status).toBe(400);
  expect((await post('{}')).status).toBe(400);
  expect((await post('x'.repeat(1001))).status).toBe(413);
  expect(await readdir(directory)).toHaveLength(0);
});

it('accepts assisted-navigation beacon traces on their own endpoint', async () => {
  const { directory, post } = await setup(undefined, '/ble-traces');
  const trace = {
    kind: 'ble-trace',
    schemaVersion: 1,
    sessionId: 'ble-trace-1-abc',
    detectorRevision: 'ble-proximity-v1',
    mode: 'assist',
    startedAt: '2026-10-16T00:00:00.000Z',
    platform: 'android',
    placements: {
      schemaVersion: 1,
      venueId: 'v',
      venueRevision: '1',
      deviceProfile: 'p',
      beacons: [{ tag: 'B1', floorId: 'f', x: 1, y: 2, referenceRssi: -60 }],
    },
    config: {
      windowSeconds: 2,
      minSamples: 3,
      nearDeltaDb: 8,
      marginDb: 6,
      holdSeconds: 1,
      releaseDeltaDb: 14,
    },
    samples: [{ t: 0.1, tag: 'B1', rssi: -61 }],
    events: [],
    droppedSamples: 0,
    pdr: [{ t: 1, x: 1, y: 1 }],
    fused: [{ t: 1, x: 1, y: 1.2, sigma: 0.9 }],
  };
  const body = JSON.stringify(trace);
  const response = await post(body);
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(receipt.sessionId).toBe('ble-trace-1-abc');
  const files = await readdir(directory);
  expect(files).toEqual([
    `${createHash('sha256').update(body).digest('hex')}.json`,
  ]);
  expect((await post(JSON.stringify({ ...trace, mode: 'other' }))).status).toBe(
    400,
  );
});
it('accepts walk logs with pressure and floor decisions, byte for byte', async () => {
  const { directory, post } = await setup(undefined, '/ble-traces');
  const trace = {
    kind: 'ble-trace',
    schemaVersion: 1,
    sessionId: 'ble-trace-1764590400000-floor',
    detectorRevision: 'ble-proximity-v1',
    mode: 'assist',
    startedAt: '2026-12-01T09:00:00.000Z',
    platform: 'ios',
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
    fused: [{ t: 0, x: 1, y: 1, sigma: 1.2, floorId: 'ground' }],
    pressure: [
      { t: 0.5, pressureHPa: 950.21, stepping: false },
      { t: 1, pressureHPa: 950.19, stepping: true },
    ],
    floorConfig: {
      floorHeight: 3.6,
      threshold: 0.6,
      quietSpeed: 0.06,
      settleSeconds: 2.5,
      minRiseSeconds: 1.2,
      driftSeconds: 60,
      staleSeconds: 25,
    },
    floorEvents: [
      {
        t: 1,
        kind: 'barometer',
        floorId: 'level-1',
        floors: 1,
        deltaMetres: 3.5,
        via: 'stairs',
        confidence: 0.95,
        switched: true,
      },
    ],
  };
  const body = JSON.stringify(trace);
  const response = await post(body);
  expect(response.status).toBe(200);
  const name = `${createHash('sha256').update(body).digest('hex')}.json`;
  expect(await readdir(directory)).toEqual([name]);
  expect(await readFile(join(directory, name), 'utf8')).toBe(body);
  // A floor decision of an unknown kind is not a TURN walk log.
  expect(
    (
      await post(
        JSON.stringify({
          ...trace,
          floorEvents: [{ t: 1, kind: 'guess', floorId: 'x' }],
        }),
      )
    ).status,
  ).toBe(400);
});
