import { type ModelUploadStatus } from '@spriter/shared';
import { type SqlExecutorPort } from '../../../db/pg-executor.ts';
import {
  isPgErrorCode,
  isValidUuid,
  normalizePgTimestamp,
  POSTGRES_SEED_LEAD_ID,
  POSTGRES_SEED_MODEL_FILE_HASH,
  POSTGRES_SEED_MODEL_FILE_SIZE,
  POSTGRES_SEED_MODEL_ID,
  POSTGRES_SEED_MODEL_NAME,
  POSTGRES_SEED_MODEL_STORAGE_KEY,
} from '../../../db/seed-constants.ts';
import { type InternalDbModelRecord, type ModelRepositoryPort } from '../domain/ports.ts';

interface RawPgModelRow {
  id: string;
  name: string;
  storage_key: string;
  file_size: string | number;
  file_hash: string;
  status: ModelUploadStatus;
  uploaded_by: string;
  created_at: Date | string;
}

export function getDefaultPostgresSeedModel(): InternalDbModelRecord {
  return {
    id: POSTGRES_SEED_MODEL_ID,
    name: POSTGRES_SEED_MODEL_NAME,
    storage_key: POSTGRES_SEED_MODEL_STORAGE_KEY,
    file_size: POSTGRES_SEED_MODEL_FILE_SIZE,
    file_hash: POSTGRES_SEED_MODEL_FILE_HASH,
    status: 'READY',
    uploaded_by: POSTGRES_SEED_LEAD_ID,
    created_at: '2026-10-25T00:00:00.000Z',
  };
}

function mapModelRow(row: RawPgModelRow): InternalDbModelRecord {
  // PostgreSQL `BIGINT` (`int8`) is returned as a decimal string by `node-postgres`.
  const parsedSize = typeof row.file_size === 'number' ? row.file_size : Number(row.file_size);
  return {
    id: row.id,
    name: row.name,
    storage_key: row.storage_key,
    file_size: Number.isFinite(parsedSize) ? parsedSize : 0,
    file_hash: row.file_hash,
    status: row.status,
    uploaded_by: row.uploaded_by,
    created_at: normalizePgTimestamp(row.created_at) ?? new Date(0).toISOString(),
  };
}

export class PostgresModelRepository implements ModelRepositoryPort {
  private readonly db: SqlExecutorPort;

  constructor(db: SqlExecutorPort) {
    this.db = db;
  }

  public async findById(id: string): Promise<InternalDbModelRecord | undefined> {
    if (!isValidUuid(id)) {
      return undefined;
    }
    try {
      const res = await this.db.query<RawPgModelRow>(
        `SELECT id, name, storage_key, file_size, file_hash, status, uploaded_by, created_at
         FROM models
         WHERE id = $1::uuid
         LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      return row ? mapModelRow(row) : undefined;
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return undefined;
      }
      throw err;
    }
  }

  public async listAll(): Promise<InternalDbModelRecord[]> {
    const res = await this.db.query<RawPgModelRow>(
      `SELECT id, name, storage_key, file_size, file_hash, status, uploaded_by, created_at
       FROM models
       ORDER BY created_at DESC, id ASC`,
    );
    return res.rows.map(mapModelRow);
  }

  public async save(record: InternalDbModelRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO models (
         id, name, storage_key, file_size, file_hash, status, uploaded_by, created_at
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8::timestamptz)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         storage_key = EXCLUDED.storage_key,
         file_size = EXCLUDED.file_size,
         file_hash = EXCLUDED.file_hash,
         status = EXCLUDED.status`,
      [
        record.id,
        record.name,
        record.storage_key,
        record.file_size,
        record.file_hash,
        record.status,
        record.uploaded_by,
        record.created_at,
      ],
    );
  }

  /**
   * Idempotently seeds the default demo model (`turbine_housing_v1.glb`) with deterministic UUIDv4.
   * Requires the `uploaded_by` user (`POSTGRES_SEED_LEAD_ID`) to exist first.
   */
  public async seedDefaultModel(
    model: InternalDbModelRecord = getDefaultPostgresSeedModel(),
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO models (
         id, name, storage_key, file_size, file_hash, status, uploaded_by, created_at
       ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        model.id,
        model.name,
        model.storage_key,
        model.file_size,
        model.file_hash,
        model.status,
        model.uploaded_by,
        model.created_at,
      ],
    );
  }
}
