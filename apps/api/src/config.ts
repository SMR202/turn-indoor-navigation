import { resolve } from 'node:path';
import { z } from 'zod';

const flag = z
  .enum(['on', 'off', '1', '0', 'true', 'false'])
  .transform((v) => v === 'on' || v === '1' || v === 'true');
const text = z.string().trim().min(1);

const environment = z.object({
  TURN_ENV: z.enum(['production', 'development']).default('development'),
  TURN_API_PORT: z.coerce.number().int().min(0).max(65535).optional(),
  PORT: z.coerce.number().int().min(0).max(65535).optional(),
  TURN_DATA_DIR: text.optional(),
  TURN_PUBLIC_URL: z
    .url()
    .transform((u) => u.replace(/\/+$/, ''))
    .optional(),
  TURN_ADMIN_EMAIL: z.email().optional(),
  /** Shows a new password link for that account at every start, until it is unset. */
  TURN_ADMIN_RESET: flag.default(false),
  TURN_CONTACT_EMAIL: z.email().optional(),
  TURN_TRUSTED_PROXIES: z.coerce.number().int().min(0).max(5).default(0),
  TURN_DEV_AUTH: flag.optional(),
  TURN_DEMO_VENUE: flag.optional(),
  TURN_API_PRIVATE_LAN: flag.optional(),
  TURN_WEB_DIR: text.optional(),
  TURN_STUDIO_DIR: text.optional(),
  TURN_MAP_ASSETS_DIR: text.optional(),
  TURN_ANDROID_PACKAGE: text.optional(),
  /** SHA-256 fingerprints of the app signing keys, separated by commas. */
  TURN_ANDROID_CERT_SHA256: text.optional(),
  /** Apple app id with the team in front, such as ABCDE12345.com.example.app. */
  TURN_IOS_APP_ID: text.optional(),
});

/**
 * The server's settings, from environment variables. `TURN_ENV=production` is the hosted server:
 * passwords only, no demo accounts and no private LAN venues. Anything else is the development
 * server on a team computer. Settings that would be unsafe stop the server instead of being used.
 */
export function readConfig(
  env: Record<string, string | undefined>,
  root: string,
) {
  const parsed = environment.safeParse(
    // An empty variable means "not set", as hosting dashboards leave them.
    Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')),
  );
  if (!parsed.success)
    throw new Error(
      `Server settings are not valid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  const e = parsed.data;
  const production = e.TURN_ENV === 'production';
  if (production) {
    if (e.TURN_DEV_AUTH)
      throw new Error(
        'TURN_DEV_AUTH signs people in without a password. It cannot be used in production.',
      );
    if (e.TURN_API_PRIVATE_LAN)
      throw new Error(
        'TURN_API_PRIVATE_LAN serves private venues to everyone. It cannot be used in production.',
      );
    if (!e.TURN_PUBLIC_URL?.startsWith('https://'))
      throw new Error(
        'Set TURN_PUBLIC_URL to the https address people open, such as https://turn.example.',
      );
    if (!e.TURN_CONTACT_EMAIL)
      throw new Error(
        'Set TURN_CONTACT_EMAIL: the privacy page must say how to reach you.',
      );
  }
  return {
    production,
    port: e.TURN_API_PORT ?? e.PORT ?? 8090,
    dataDir: e.TURN_DATA_DIR ?? resolve(root, 'work/api-data'),
    publicUrl: e.TURN_PUBLIC_URL,
    adminEmail: e.TURN_ADMIN_EMAIL?.toLowerCase(),
    adminReset: e.TURN_ADMIN_RESET,
    contactEmail: e.TURN_CONTACT_EMAIL,
    trustedProxies: e.TURN_TRUSTED_PROXIES,
    devAuth: e.TURN_DEV_AUTH ?? !production,
    demoVenue: e.TURN_DEMO_VENUE ?? !production,
    privateLan: e.TURN_API_PRIVATE_LAN ?? !production,
    webDir: e.TURN_WEB_DIR,
    studioDir: e.TURN_STUDIO_DIR,
    mapAssetsDir:
      e.TURN_MAP_ASSETS_DIR ?? resolve(root, 'packages/map-scene/assets'),
    android:
      e.TURN_ANDROID_PACKAGE && e.TURN_ANDROID_CERT_SHA256
        ? {
            package: e.TURN_ANDROID_PACKAGE,
            fingerprints: e.TURN_ANDROID_CERT_SHA256.split(',').map((x) =>
              x.trim().toUpperCase(),
            ),
          }
        : undefined,
    iosAppId: e.TURN_IOS_APP_ID,
  };
}
export type ServerConfig = ReturnType<typeof readConfig>;
