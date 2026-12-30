import type { ConfigContext, ExpoConfig } from 'expo/config';
import { withGradleProperties } from 'expo/config-plugins';

/** Release builds of this app run out of memory with the 2 GB that new projects give Gradle. */
const withGradleMemory = (config: ExpoConfig) =>
  withGradleProperties(config, (c) => {
    const key = 'org.gradle.jvmargs';
    c.modResults = [
      ...c.modResults.filter((p) => p.type !== 'property' || p.key !== key),
      { type: 'property', key, value: '-Xmx5g -XX:MaxMetaspaceSize=1g' },
    ];
    return c;
  });

/**
 * app.json is the development app. TURN_APP_VARIANT=production makes the app for the stores: its
 * own id (so both can be on one phone), the hosted server's address, and links that open it.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  const base = config as ExpoConfig;
  if (process.env.TURN_APP_VARIANT !== 'production') return base;
  const server = process.env.EXPO_PUBLIC_TURN_API;
  if (!server?.startsWith('https://'))
    throw new Error(
      'Set EXPO_PUBLIC_TURN_API to the https address of the hosted TURN server.',
    );
  // The id cannot be changed after the first upload to a store.
  const id = process.env.TURN_APP_ID ?? 'com.turnindoor.app';
  const host = new URL(server).host;
  const projectId = process.env.EAS_PROJECT_ID;
  return withGradleMemory({
    ...base,
    version: process.env.TURN_APP_VERSION ?? base.version,
    ios: {
      ...base.ios,
      bundleIdentifier: id,
      associatedDomains: [`applinks:${host}`],
    },
    android: {
      ...base.android,
      package: id,
      versionCode: Number(process.env.TURN_VERSION_CODE ?? 1),
      intentFilters: [
        {
          action: 'VIEW',
          autoVerify: true,
          data: [{ scheme: 'https', host, pathPrefix: '/v/' }],
          category: ['BROWSABLE', 'DEFAULT'],
        },
      ],
    },
    ...(projectId ? { extra: { ...base.extra, eas: { projectId } } } : {}),
  });
};
