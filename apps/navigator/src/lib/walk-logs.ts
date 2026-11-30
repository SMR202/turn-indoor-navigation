import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import type {
  BleTraceRecord,
  FloorChangeConfig,
  FloorLogEvent,
} from '@turn/positioning-core';
import type { LivePositioning } from '@turn/positioning-runtime';

/**
 * Walk logs (Plan 006): every live walk's record (walking, fused path, beacons, barometer and floor
 * decisions) for tuning floor changes and positioning from real walks.
 *
 * Kept only in builds paired with a test computer (`npm run demo` sets the inbox address and token
 * when it bundles the app; JavaScript only, no new build). A visitor's app never records them, so its
 * "position stays on this phone" promise holds. Logs leave the phone only when someone taps Send,
 * and only to that computer (`tooling/test-inbox.ts`, saved in `work/test-inbox`).
 */
const INBOX_URL = process.env.EXPO_PUBLIC_TEST_INBOX_URL;
const INBOX_TOKEN = process.env.EXPO_PUBLIC_TEST_INBOX_TOKEN;
export const walkLogsEnabled = Boolean(INBOX_URL && INBOX_TOKEN);

const FOLDER = 'walk-logs';
const ID = /^ble-trace-[a-z0-9-]+$/;
/** The newest logs only: older ones are never needed on the phone. */
const MAX_LOGS = 40;

// ---- Recording: floor sensing writes into the live session that is running now ----------------

type Recorder = { live: LivePositioning; floorId: string };
let recorder: Recorder | null = null;
let lastConfig: { floorId: string; config: FloorChangeConfig } | null = null;

/** The live session now recording, on this floor (set by `useLiveSession` on each start). */
export function attachWalkRecorder(live: LivePositioning, floorId: string) {
  if (!walkLogsEnabled) return;
  recorder = { live, floorId };
  // The floor detector keeps running when only the live session restarted on the same floor.
  if (lastConfig?.floorId === floorId)
    live.recordFloorConfig(lastConfig.config);
}
export function detachWalkRecorder(live: LivePositioning) {
  if (recorder?.live === live) recorder = null;
}

/**
 * Where floor sensing reports (see `floor-sense.ts`). `floorId` is the floor its detector run
 * started on, so a run that is ending because the floor just changed cannot write into the new
 * floor's log: each log holds exactly what one detector run saw, and replays to the same events.
 */
export const walkLog = {
  floorConfig(floorId: string, config: FloorChangeConfig) {
    lastConfig = { floorId, config };
    if (recorder?.floorId === floorId) recorder.live.recordFloorConfig(config);
  },
  pressure(
    floorId: string,
    sample: { t: number; pressureHPa: number; stepping?: boolean },
  ) {
    if (recorder?.floorId === floorId) recorder.live.recordPressure(sample);
  },
  floorEvent(
    floorId: string,
    event: Omit<FloorLogEvent, 't'> & { t?: number },
  ) {
    if (recorder?.floorId === floorId) recorder.live.recordFloorEvent(event);
  },
};

// ---- Storage on the phone -----------------------------------------------------------------------

const listeners = new Set<() => void>();
/** Called whenever a log is saved or removed; returns the unsubscribe function. */
export function onWalkLogsChanged(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const changed = () => {
  for (const l of listeners) l();
};

const webKey = (id: string) => `turn.walk-log.${id}`;
function folder() {
  return new Directory(Paths.document, 'turn-app', FOLDER);
}
function ids(): string[] {
  try {
    const names =
      Platform.OS === 'web'
        ? Object.keys(globalThis.localStorage ?? {})
            .filter((k) => k.startsWith('turn.walk-log.'))
            .map((k) => k.slice('turn.walk-log.'.length))
        : folder().exists
          ? folder()
              .list()
              .filter((f) => f instanceof File && f.name.endsWith('.json'))
              .map((f) => f.name.slice(0, -'.json'.length))
          : [];
    // Session ids start with the time, so the newest sort first.
    return names
      .filter((n) => ID.test(n))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}
function read(id: string): string | null {
  try {
    if (Platform.OS === 'web')
      return globalThis.localStorage?.getItem(webKey(id)) ?? null;
    const file = new File(folder(), `${id}.json`);
    return file.exists ? file.textSync() : null;
  } catch {
    return null;
  }
}
function remove(id: string) {
  if (!ID.test(id)) return;
  try {
    if (Platform.OS === 'web') globalThis.localStorage?.removeItem(webKey(id));
    else {
      const file = new File(folder(), `${id}.json`);
      if (file.exists) file.delete();
    }
  } catch {
    // Best effort: a log that stays is sent again, and the computer drops the duplicate.
  }
}

/** Number of walk logs waiting on this phone. */
export function walkLogCount() {
  return ids().length;
}

/**
 * Saves a finished walk's record (the live session calls this when it stops or changes floor).
 * Written on the next tick so a floor switch is not held up, and never throws.
 */
export function saveWalkLog(trace: BleTraceRecord) {
  if (!walkLogsEnabled || !ID.test(trace.sessionId)) return;
  // A walk that heard, walked and measured nothing carries no evidence.
  if (
    !trace.samples.length &&
    !trace.events.length &&
    !trace.fused?.length &&
    !trace.pressure?.length
  )
    return;
  setTimeout(() => {
    try {
      const raw = JSON.stringify(trace);
      if (Platform.OS === 'web')
        globalThis.localStorage?.setItem(webKey(trace.sessionId), raw);
      else {
        const dir = folder();
        dir.create({ intermediates: true, idempotent: true });
        const file = new File(dir, `${trace.sessionId}.json`);
        file.create({ overwrite: true });
        file.write(raw);
      }
      for (const old of ids().slice(MAX_LOGS)) remove(old);
    } catch {
      // Logging must never break navigation.
    }
    changed();
  }, 0);
}

// ---- Sending to the paired computer -------------------------------------------------------------

async function post(raw: string, sessionId: string) {
  if (!INBOX_URL || !INBOX_TOKEN)
    throw new Error(
      'This build is not paired with a computer. Start npm run demo and reload TURN from its QR.',
    );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(`${INBOX_URL}/ble-traces`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${INBOX_TOKEN}`,
      },
      body: raw,
      signal: controller.signal,
    });
    const receipt = (await response.json()) as {
      stored?: boolean;
      sha256?: string;
      sessionId?: string;
      error?: string;
    };
    if (
      !response.ok ||
      receipt.stored !== true ||
      !/^[a-f0-9]{64}$/.test(receipt.sha256 ?? '') ||
      receipt.sessionId !== sessionId
    )
      throw new Error(
        receipt.error ?? 'The computer did not confirm saving the log. Retry.',
      );
  } catch (error) {
    if (
      error instanceof TypeError ||
      (error instanceof Error && error.name === 'AbortError')
    )
      throw new Error(
        'Cannot reach your computer. Keep npm run demo running, use the same network and retry. The logs are still on this phone.',
        { cause: error },
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends every waiting log, oldest first, and deletes each one only after the computer confirms it
 * (the same receipt check as the test app). Stops at the first failure; what is left stays.
 */
export async function sendWalkLogs(
  progress?: (done: number, total: number) => void,
): Promise<number> {
  const list = ids().reverse();
  let sent = 0;
  try {
    for (const id of list) {
      progress?.(sent, list.length);
      const raw = read(id);
      // Unreadable just now: keep it for the next try rather than lose it.
      if (!raw) continue;
      await post(raw, id);
      remove(id);
      sent++;
    }
    progress?.(sent, list.length);
    return sent;
  } finally {
    changed();
  }
}
