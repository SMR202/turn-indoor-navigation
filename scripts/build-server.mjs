// Builds everything a hosted TURN server needs into dist/server: the server as one file, TURN
// Studio, the visitor web app and the map's labels and icons. Only code and the fictional demo
// venue go in; private venues of this computer are never read.
//   npm run build:server
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'dist/server');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const run = (cmd, args, cwd, env = {}) =>
  new Promise((done, fail) =>
    spawn(cmd, args, {
      cwd: resolve(root, cwd),
      env: { ...process.env, ...env },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
      .on('error', fail)
      .on('exit', (code) =>
        code ? fail(new Error(`${cmd} ${args[0]} failed (${code})`)) : done(),
      ),
  );

await Promise.all([
  build({
    entryPoints: [resolve(root, 'apps/api/src/server.ts')],
    outfile: resolve(out, 'server.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    sourcemap: 'linked',
    // Some dependencies are CommonJS and still call require for Node's own modules.
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  }),
  run('npx', ['vite', 'build', '--base', '/studio/'], 'apps/console'),
  // The server's own address is used at run time, so one build works on any host.
  run('npx', ['expo', 'export', '--platform', 'web'], 'apps/navigator', {
    EXPO_PUBLIC_TURN_API: '',
    CI: '1',
  }),
]);
cpSync(resolve(root, 'apps/console/dist'), resolve(out, 'studio'), {
  recursive: true,
});
cpSync(resolve(root, 'apps/navigator/dist'), resolve(out, 'web'), {
  recursive: true,
});
cpSync(resolve(root, 'packages/map-scene/assets'), resolve(out, 'map'), {
  recursive: true,
});
writeFileSync(resolve(out, 'package.json'), '{ "type": "module" }\n');
console.log(`Server ready in ${out}`);
