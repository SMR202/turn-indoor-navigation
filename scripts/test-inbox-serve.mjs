// Runs only the private test inbox (tooling/test-inbox.ts) so `npm run demo` can receive walk logs
// from the visitor app. Development only; write-only; files land in work/test-inbox (git-ignored).
//
//   TURN_INBOX_TOKEN=<64 hex> [TURN_INBOX_PORT=8083] tsx scripts/test-inbox-serve.mjs
import { resolve } from 'node:path';
import { createTestInbox } from '../tooling/test-inbox.ts';

const token = process.env.TURN_INBOX_TOKEN ?? '';
if (!/^[a-f0-9]{64}$/.test(token)) {
  console.error('TURN_INBOX_TOKEN must be 64 hex characters.');
  process.exit(1);
}
const port = Number(process.env.TURN_INBOX_PORT ?? 8083);
const directory = resolve('work/test-inbox');
const inbox = createTestInbox(directory, token);
inbox.listen(port, '0.0.0.0', () =>
  console.log(`Test inbox on port ${port}; logs saved in ${directory}`),
);
inbox.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
