import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';

// scrypt with N = 2^15, r = 8, p = 3 (an OWASP-recommended setting), stored with the hash so it
// can be raised later without breaking existing passwords.
const N = 2 ** 15;
const r = 8;
const p = 3;
const KEY_BYTES = 32;

const scrypt = (
  password: string,
  salt: Buffer,
  cost: { N: number; r: number; p: number },
) =>
  new Promise<Buffer>((done, fail) =>
    scryptCallback(
      password.normalize('NFKC'),
      salt,
      KEY_BYTES,
      { ...cost, maxmem: 256 * cost.N * cost.r },
      (error, key) => (error ? fail(error) : done(key)),
    ),
  );

export const passwordSchema = z
  .string()
  .min(12, 'Use at least 12 characters.')
  .max(200);

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** A hash no password matches: checked for unknown emails so they take as long as known ones. */
let nobody: Promise<string> | undefined;

export async function verifyPassword(password: string, stored: string | null) {
  nobody ??= hashPassword(randomBytes(24).toString('hex'));
  const [scheme, cost, block, parallel, salt, key] = (
    stored ?? (await nobody)
  ).split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), {
    N: Number(cost),
    r: Number(block),
    p: Number(parallel),
  });
  return (
    stored !== null &&
    actual.length === expected.length &&
    timingSafeEqual(actual, expected)
  );
}

/** Secrets handed out once (sessions, invitations, phone setup) are kept only as their hash. */
export const newSecret = () => randomBytes(32).toString('base64url');
export const secretHash = (secret: string) =>
  createHash('sha256').update(secret).digest('hex');

/** Eight characters a person can read out: no 0 or O, no 1, I or L. */
export function newSetupCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const usable = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < 8) {
    // Bytes past the last whole multiple of the alphabet are skipped: letters stay equally likely.
    const byte = randomBytes(1)[0]!;
    if (byte < usable) out += alphabet[byte % alphabet.length];
  }
  return out;
}
