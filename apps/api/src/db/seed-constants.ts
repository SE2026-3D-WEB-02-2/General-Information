/**
 * Deterministic UUIDv4 seed constants & PostgreSQL helper utilities for dev/test seeding.
 *
 * All IDs strictly conform to RFC 4122 UUIDv4 (`xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx`)
 * so they satisfy PostgreSQL `UUID` primary/foreign key constraints in `0000_init.sql`.
 */
export const POSTGRES_SEED_LEAD_ID = '00000000-0000-4000-8000-000000000001';
export const POSTGRES_SEED_HUY_ID = '00000000-0000-4000-8000-000000000002';
export const POSTGRES_SEED_HIEU_ID = '00000000-0000-4000-8000-000000000003';
export const POSTGRES_SEED_MODEL_ID = '00000000-0000-4000-8000-000000000101';

export const POSTGRES_SEED_MODEL_NAME = 'turbine_housing_v1.glb';
export const POSTGRES_SEED_MODEL_STORAGE_KEY = `models/${POSTGRES_SEED_MODEL_ID}/${POSTGRES_SEED_MODEL_NAME}`;
/** Matches actual byte length and SHA-256 digest of `infra/seed/turbine_housing_v1.glb`. */
export const POSTGRES_SEED_MODEL_FILE_SIZE = 1644;
export const POSTGRES_SEED_MODEL_FILE_HASH =
  '1514b022dc01add5f89571701688d00df16819dec1a5fa39891c86a2eaf2e0f8';

const CANONICAL_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validates canonical 36-character hyphenated UUID syntax accepted by PostgreSQL `UUID` columns.
 * Used as a pre-flight guard so non-UUID path params / cursors return `undefined` / empty cleanly
 * instead of triggering PostgreSQL `22P02` (`invalid_text_representation`) errors.
 */
export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID_REGEX.test(value);
}

/**
 * Checks whether an unknown error carries a specific PostgreSQL SQLSTATE error code
 * (e.g. `'23505'` unique_violation, `'22P02'` invalid_text_representation).
 */
export function isPgErrorCode(err: unknown, pgCode: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === pgCode
  );
}

/**
 * Extracts optional PostgreSQL constraint name from a `pg` driver error object.
 */
export function getPgErrorConstraint(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'constraint' in err) {
    const constraint = (err as { constraint?: unknown }).constraint;
    return typeof constraint === 'string' ? constraint : undefined;
  }
  return undefined;
}

/**
 * Normalizes PostgreSQL `TIMESTAMPTZ` values (which `node-postgres` returns as `Date` instances,
 * or RFC 3339 strings inside `json_build_object(...)`) into canonical UTC ISO-8601 strings.
 */
export function normalizePgTimestamp(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'string') {
    const parsedMs = Date.parse(value);
    return Number.isNaN(parsedMs) ? value : new Date(parsedMs).toISOString();
  }
  return undefined;
}
