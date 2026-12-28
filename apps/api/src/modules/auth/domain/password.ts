import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const KEY_LENGTH_BYTES = 64;

export const MAX_PASSWORD_LENGTH = 128;

/**
 * Synchronous scrypt hash helper intended ONLY for deterministic constructor/test fixture seeding.
 * Runtime registration/login MUST use the async `hashPasswordScrypt` and `verifyPasswordScrypt`
 * helpers to avoid blocking the Node.js event loop.
 */
export function hashPasswordScryptSync(password: string, saltHex?: string): string {
  const salt = saltHex ?? randomBytes(16).toString('hex');
  const derivedKey = scryptSync(password, salt, KEY_LENGTH_BYTES).toString('hex');
  return `scrypt$${salt}$${derivedKey}`;
}

export async function hashPasswordScrypt(password: string, saltHex?: string): Promise<string> {
  const salt = saltHex ?? randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, KEY_LENGTH_BYTES)) as Buffer;
  return `scrypt$${salt}$${derivedKey.toString('hex')}`;
}

export async function verifyPasswordScrypt(
  password: string,
  storedHash: string,
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== KEY_LENGTH_BYTES) {
    return false;
  }
  const candidateBuf = (await scryptAsync(password, salt, KEY_LENGTH_BYTES)) as Buffer;
  return candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf);
}

/**
 * Precomputed scrypt digest used during login when an email is not found, ensuring
 * constant-work verification to mitigate user-enumeration timing oracles.
 */
export const DUMMY_SCRYPT_HASH = hashPasswordScryptSync(
  'spriter-dummy-constant-time-password-2026',
  'a1b2c3d4e5f60718293a4b5c6d7e8f90',
);
