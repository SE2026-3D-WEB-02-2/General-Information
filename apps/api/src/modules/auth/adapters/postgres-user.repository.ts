import { type UserRole } from '@spriter/shared';
import { type SqlExecutorPort } from '../../../db/pg-executor.ts';
import {
  getPgErrorConstraint,
  isPgErrorCode,
  isValidUuid,
  normalizePgTimestamp,
  POSTGRES_SEED_HIEU_ID,
  POSTGRES_SEED_HUY_ID,
  POSTGRES_SEED_LEAD_ID,
} from '../../../db/seed-constants.ts';
import { hashPasswordScryptSync } from '../domain/password.ts';
import { type InternalDbUserRecord, type UserRepositoryPort } from '../domain/ports.ts';

interface RawPgUserRow {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  role: UserRole;
  password_hash: string;
  created_at: Date | string;
}

/**
 * Typed persistence error raised when PostgreSQL enforces UNIQUE (`23505`) on `users.email`.
 * Exposes both domain-friendly `code` (`EMAIL_ALREADY_EXISTS`) and `pgCode` (`23505`) so
 * AuthService can convert concurrent duplicate-registration races into HTTP 409 cleanly.
 */
export class DuplicateUserEmailError extends Error {
  public readonly code = 'EMAIL_ALREADY_EXISTS' as const;
  public readonly pgCode = '23505' as const;
  public readonly email: string;

  constructor(email: string, cause?: unknown) {
    super(`Email "${email}" is already registered.`, { cause });
    this.name = 'DuplicateUserEmailError';
    this.email = email;
  }
}

let cachedDefaultSeedUsers: ReadonlyArray<InternalDbUserRecord> | null = null;

/**
 * Deterministic UUIDv4 dev/test team accounts matching `docs/E2E_DEMO_GUIDE.md` credentials.
 * Uses the exact same `scrypt$<salt>$<hex>` format verified by `AuthService`.
 */
export function getDefaultPostgresSeedUsers(): ReadonlyArray<InternalDbUserRecord> {
  if (!cachedDefaultSeedUsers) {
    cachedDefaultSeedUsers = Object.freeze([
      {
        id: POSTGRES_SEED_LEAD_ID,
        email: 'lead@spriter.local',
        name: 'Nekover2 (Tech Lead)',
        role: 'PROJECT_LEAD',
        password_hash: hashPasswordScryptSync('SpriterLead#2026', '0102030405060708090a0b0c0d0e0f10'),
        created_at: '2026-10-25T00:00:00.000Z',
      },
      {
        id: POSTGRES_SEED_HUY_ID,
        email: 'huy@spriter.local',
        name: 'Hoàng Đức Huy (3D Viewport)',
        role: 'REVIEWER',
        password_hash: hashPasswordScryptSync('Spriter3D#2026', '1112131415161718191a1b1c1d1e1f20'),
        created_at: '2026-10-25T00:00:00.000Z',
      },
      {
        id: POSTGRES_SEED_HIEU_ID,
        email: 'hieu@spriter.local',
        name: 'Hồ Trọng Hiếu (Collab UI)',
        role: 'REVIEWER',
        password_hash: hashPasswordScryptSync('SpriterUI#2026', '2122232425262728292a2b2c2d2e2f30'),
        created_at: '2026-10-25T00:00:00.000Z',
      },
    ]);
  }
  return cachedDefaultSeedUsers;
}

function mapUserRow(row: RawPgUserRow): InternalDbUserRecord {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    ...(row.avatar_url !== null && row.avatar_url !== undefined ? { avatar_url: row.avatar_url } : {}),
    role: row.role,
    password_hash: row.password_hash,
    created_at: normalizePgTimestamp(row.created_at) ?? new Date(0).toISOString(),
  };
}

export class PostgresUserRepository implements UserRepositoryPort {
  private readonly db: SqlExecutorPort;

  constructor(db: SqlExecutorPort) {
    this.db = db;
  }

  public async findByEmail(email: string): Promise<InternalDbUserRecord | undefined> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) {
      return undefined;
    }
    const res = await this.db.query<RawPgUserRow>(
      `SELECT id, email, name, avatar_url, role, password_hash, created_at
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1`,
      [normalized],
    );
    const row = res.rows[0];
    return row ? mapUserRow(row) : undefined;
  }

  public async findById(id: string): Promise<InternalDbUserRecord | undefined> {
    if (!isValidUuid(id)) {
      return undefined;
    }
    try {
      const res = await this.db.query<RawPgUserRow>(
        `SELECT id, email, name, avatar_url, role, password_hash, created_at
         FROM users
         WHERE id = $1::uuid
         LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      return row ? mapUserRow(row) : undefined;
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return undefined;
      }
      throw err;
    }
  }

  public async insert(user: InternalDbUserRecord): Promise<void> {
    const normalizedEmail = user.email.trim().toLowerCase();
    try {
      await this.db.query(
        `INSERT INTO users (id, email, name, avatar_url, role, password_hash, created_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [
          user.id,
          normalizedEmail,
          user.name,
          user.avatar_url ?? null,
          user.role,
          user.password_hash,
          user.created_at,
        ],
      );
    } catch (err) {
      if (isPgErrorCode(err, '23505')) {
        const constraint = getPgErrorConstraint(err);
        if (!constraint || constraint.toLowerCase().includes('email')) {
          throw new DuplicateUserEmailError(normalizedEmail, err);
        }
      }
      throw err;
    }
  }

  /**
   * Idempotently seeds deterministic UUIDv4 dev/test team accounts (`ON CONFLICT DO NOTHING`).
   */
  public async seedDefaultUsers(
    users: ReadonlyArray<InternalDbUserRecord> = getDefaultPostgresSeedUsers(),
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const user of users) {
        await tx.query(
          `INSERT INTO users (id, email, name, avatar_url, role, password_hash, created_at)
           VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::timestamptz)
           ON CONFLICT DO NOTHING`,
          [
            user.id,
            user.email.trim().toLowerCase(),
            user.name,
            user.avatar_url ?? null,
            user.role,
            user.password_hash,
            user.created_at,
          ],
        );
      }
    });
  }
}
