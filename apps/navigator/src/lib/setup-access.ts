import { useSyncExternalStore } from 'react';
import { load, save } from './storage';

/**
 * The right to place and calibrate one venue's beacons, given to this phone by a setup code from
 * TURN Studio. The server checks it on every change; here it only decides what to offer.
 */
type Access = { token: string; venueId: string; expiresAt: string };
const KEY = 'setup-access';
const listeners = new Set<() => void>();
let list: Access[] | null = null;

const all = () => (list ??= load<Access[]>(KEY, []));
const live = (a: Access) => Date.parse(a.expiresAt) > Date.now();

function store(next: Access[]) {
  list = next;
  save(KEY, next);
  for (const l of listeners) l();
}

export const setupToken = (venueId: string) =>
  all().find((a) => a.venueId === venueId && live(a))?.token ?? null;

export const addSetupAccess = (access: Access) =>
  store([
    ...all().filter((a) => live(a) && a.venueId !== access.venueId),
    access,
  ]);

/** The server no longer accepts this phone: the code was revoked or has ended. */
export const dropSetupAccess = (venueId: string) =>
  store(all().filter((a) => a.venueId !== venueId));

/** Whether this phone may set up the venue's beacons for everyone. */
export function useSetupAccess(venueId: string) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => setupToken(venueId) !== null,
    () => false,
  );
}

/** The venue a server path is about, for requests that may need this phone's setup right. */
export function venueOfPath(path: string): string | null {
  const m = /^\/public\/venues\/([^/?]+)\//.exec(path);
  return m ? decodeURIComponent(m[1]!) : null;
}
