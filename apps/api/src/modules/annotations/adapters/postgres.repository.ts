import {
  ADR_001_CONFLICT_RATE_THRESHOLD,
  type CameraState,
  type CommentSummary,
  type ImportItemError,
  type OperationalTelemetryDto,
  type Vec3,
} from '@spriter/shared';
import { type SqlExecutorPort } from '../../../db/pg-executor.ts';
import { isPgErrorCode, isValidUuid, normalizePgTimestamp } from '../../../db/seed-constants.ts';
import {
  OPERATIONAL_LOG_TTL_DAYS,
  type AnnotationRepositoryPort,
  type AnnotationStatus,
  ImportPersistenceValidationError,
  ImportVersionGuardError,
  type InternalDbAnnotationRecord,
  type ModelMetadataRecord,
  type OperationalAuditLogEntry,
} from '../domain/ports.ts';

export type { SqlExecutorPort };

export interface AnnotationVersionEntry {
  id: string;
  version: number;
}

export interface PostgresAnnotationRepositoryOptions {
  /**
   * When true, `listByModel` immediately returns an empty page for non-UUID `modelId`
   * without issuing a DB round-trip. When false (default for legacy mock-SQL tests),
   * `listByModel` still guards invalid `cursor` UUIDs up front and gracefully catches
   * PostgreSQL `22P02` (`invalid_text_representation`) errors on real databases.
   */
  strictUuidCheck?: boolean;
}

interface RawPgCommentJson {
  id: string;
  annotationId?: string | null;
  authorId: string;
  authorName?: string | null;
  content: string;
  createdAt: Date | string;
}

interface RawPgAnnotationRow {
  id: string;
  model_id: string;
  author_id: string;
  author_name?: string | null;
  status: AnnotationStatus;
  version: number | string;
  position: Vec3;
  normal: Vec3;
  camera_state?: CameraState | null;
  mesh_name?: string | null;
  comments?: RawPgCommentJson[] | null;
  created_at?: Date | string | null;
  updated_at: Date | string;
}

interface RawPgAuditLogRow {
  event_id: string;
  annotation_id: string;
  actor_id: string;
  outcome: OperationalAuditLogEntry['outcome'];
  expected_version: number | string;
  actual_version: number | string;
  created_at: Date | string;
  expires_at: Date | string;
}

interface RawPgTelemetryRow {
  total_audit_events: number | string;
  updated_count: number | string;
  conflict_count: number | string;
  invariant_violation_count: number | string;
}

function foreignCommentError(index: number, annotationId: string, commentId: string): ImportItemError {
  return {
    index,
    annotationId,
    reasonCode: 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION',
    message: `Comment id "${commentId}" already belongs to another annotation and cannot be imported here.`,
  };
}

const EMPTY_AUDIT_LOGS: ReadonlyArray<OperationalAuditLogEntry> = Object.freeze([]);

function defaultCameraState(position: Vec3): CameraState {
  return {
    position: [0, 0, 5],
    target: [...position] as Vec3,
  };
}

function mapCommentJson(raw: RawPgCommentJson): CommentSummary {
  return {
    id: raw.id,
    ...(raw.annotationId ? { annotationId: raw.annotationId } : {}),
    authorId: raw.authorId,
    ...(raw.authorName !== null && raw.authorName !== undefined ? { authorName: raw.authorName } : {}),
    content: raw.content,
    createdAt: normalizePgTimestamp(raw.createdAt) ?? String(raw.createdAt),
  };
}

function mapAnnotationRow(row: RawPgAnnotationRow): InternalDbAnnotationRecord {
  const updatedAt = normalizePgTimestamp(row.updated_at) ?? new Date(0).toISOString();
  const createdAt = normalizePgTimestamp(row.created_at);
  const rawComments = Array.isArray(row.comments) ? row.comments : [];

  return {
    id: row.id,
    model_id: row.model_id,
    author_id: row.author_id,
    ...(row.author_name !== null && row.author_name !== undefined
      ? { author_name: row.author_name }
      : {}),
    status: row.status,
    version: Number(row.version),
    position: [...row.position] as Vec3,
    normal: [...row.normal] as Vec3,
    ...(row.camera_state !== null && row.camera_state !== undefined
      ? {
          camera_state: {
            position: [...row.camera_state.position] as Vec3,
            target: [...row.camera_state.target] as Vec3,
          },
        }
      : {}),
    ...(row.mesh_name !== null && row.mesh_name !== undefined ? { mesh_name: row.mesh_name } : {}),
    comments: rawComments.map(mapCommentJson),
    ...(createdAt !== undefined ? { created_at: createdAt } : {}),
    updated_at: updatedAt,
  };
}

function mapAuditLogRow(row: RawPgAuditLogRow): OperationalAuditLogEntry {
  return {
    eventId: row.event_id,
    annotationId: row.annotation_id,
    actorId: row.actor_id,
    outcome: row.outcome,
    expectedVersion: Number(row.expected_version),
    actualVersion: Number(row.actual_version),
    createdAt: normalizePgTimestamp(row.created_at) ?? new Date(0).toISOString(),
    expiresAt: normalizePgTimestamp(row.expires_at) ?? new Date(0).toISOString(),
  };
}

const ANNOTATION_SELECT_COLUMNS = `
  a.id,
  a.model_id,
  a.author_id,
  u.name AS author_name,
  a.status,
  a.version,
  a.position,
  a.normal,
  a.camera_state,
  a.mesh_name,
  a.created_at,
  a.updated_at,
  COALESCE(
    (
      SELECT json_agg(
        json_build_object(
          'id', c.id,
          'annotationId', c.annotation_id,
          'authorId', c.author_id,
          'authorName', cu.name,
          'content', c.content,
          'createdAt', c.created_at
        ) ORDER BY c.created_at ASC, c.id ASC
      )
      FROM comments c
      LEFT JOIN users cu ON cu.id = c.author_id
      WHERE c.annotation_id = a.id
    ),
    '[]'::json
  ) AS comments
`.trim();

export class PostgresAnnotationRepository implements AnnotationRepositoryPort {
  private readonly db: SqlExecutorPort;
  private readonly strictUuidCheck: boolean;

  constructor(db: SqlExecutorPort, options?: PostgresAnnotationRepositoryOptions) {
    this.db = db;
    this.strictUuidCheck = options?.strictUuidCheck ?? false;
  }

  public async findModelById(modelId: string): Promise<ModelMetadataRecord | undefined> {
    if (!isValidUuid(modelId)) {
      return undefined;
    }
    try {
      const res = await this.db.query<{
        id: string;
        name: string;
        file_hash: string;
      }>(
        `SELECT id, name, file_hash
         FROM models
         WHERE id = $1::uuid AND status = 'READY'
         LIMIT 1`,
        [modelId],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        name: row.name,
        fileHash: row.file_hash,
      };
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return undefined;
      }
      throw err;
    }
  }

  public async findById(id: string): Promise<InternalDbAnnotationRecord | undefined> {
    if (!isValidUuid(id)) {
      return undefined;
    }
    try {
      const res = await this.db.query<RawPgAnnotationRow>(
        `SELECT ${ANNOTATION_SELECT_COLUMNS}
         FROM annotations a
         LEFT JOIN users u ON u.id = a.author_id
         WHERE a.id = $1::uuid
         LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      return row ? mapAnnotationRow(row) : undefined;
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return undefined;
      }
      throw err;
    }
  }

  public async findByIds(ids: readonly string[]): Promise<InternalDbAnnotationRecord[]> {
    const validIds = Array.from(new Set(ids.filter((id) => isValidUuid(id))));
    if (validIds.length === 0) {
      return [];
    }
    try {
      const res = await this.db.query<RawPgAnnotationRow>(
        `SELECT ${ANNOTATION_SELECT_COLUMNS}
         FROM annotations a
         LEFT JOIN users u ON u.id = a.author_id
         WHERE a.id = ANY($1::uuid[])`,
        [validIds],
      );
      return res.rows.map(mapAnnotationRow);
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return [];
      }
      throw err;
    }
  }

  public async listByModel(
    modelId: string,
    options: { status?: AnnotationStatus; cursor?: string; limit: number; updatedAfter?: string },
  ): Promise<{ rows: InternalDbAnnotationRecord[]; nextCursor: string | null; totalCount: number }> {
    if (options.cursor !== undefined && !isValidUuid(options.cursor)) {
      return { rows: [], nextCursor: null, totalCount: 0 };
    }
    if (this.strictUuidCheck && !isValidUuid(modelId)) {
      return { rows: [], nextCursor: null, totalCount: 0 };
    }

    try {
      const countRes = await this.db.query<{ total: number | string }>(
        `SELECT COUNT(*)::int AS total
         FROM annotations
         WHERE model_id = $1
           AND ($2::varchar IS NULL OR status = $2)
           AND ($3::timestamptz IS NULL OR updated_at >= $3::timestamptz)`,
        [modelId, options.status ?? null, options.updatedAfter ?? null],
      );
      const totalCount = Number(countRes.rows[0]?.total ?? 0);

      const listRes = await this.db.query<RawPgAnnotationRow>(
        `SELECT ${ANNOTATION_SELECT_COLUMNS}
         FROM annotations a
         LEFT JOIN users u ON u.id = a.author_id
         WHERE a.model_id = $1
           AND ($2::varchar IS NULL OR a.status = $2)
           AND ($3::timestamptz IS NULL OR a.updated_at >= $3::timestamptz)
           AND ($4::uuid IS NULL OR a.id > $4::uuid)
         ORDER BY a.id ASC
         LIMIT $5`,
        [
          modelId,
          options.status ?? null,
          options.updatedAfter ?? null,
          options.cursor ?? null,
          options.limit + 1,
        ],
      );

      const hasMore = listRes.rows.length > options.limit;
      const slicedRows = hasMore ? listRes.rows.slice(0, options.limit) : listRes.rows;
      const rows = slicedRows.map(mapAnnotationRow);
      const nextCursor = hasMore ? (rows[rows.length - 1]?.id ?? null) : null;

      return { rows, nextCursor, totalCount };
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return { rows: [], nextCursor: null, totalCount: 0 };
      }
      throw err;
    }
  }

  /**
   * Lightweight full version index for `room:join` delta/offline-deletion checks on models
   * with >1,000 annotations (avoids the 1,000-row export ceiling and omits heavy JSONB/comments).
   */
  public async listVersionIndex(modelId: string): Promise<AnnotationVersionEntry[]> {
    if (!isValidUuid(modelId)) {
      return [];
    }
    try {
      const res = await this.db.query<{ id: string; version: number | string }>(
        `SELECT id, version
         FROM annotations
         WHERE model_id = $1
         ORDER BY id ASC`,
        [modelId],
      );
      return res.rows.map((row) => ({
        id: row.id,
        version: Number(row.version),
      }));
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return [];
      }
      throw err;
    }
  }

  public async insert(
    record: InternalDbAnnotationRecord,
    audit: OperationalAuditLogEntry,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO annotations (
           id, model_id, author_id, status, version, position, normal, camera_state, mesh_name, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11)`,
        [
          record.id,
          record.model_id,
          record.author_id,
          record.status,
          record.version,
          JSON.stringify(record.position),
          JSON.stringify(record.normal),
          JSON.stringify(record.camera_state ?? defaultCameraState(record.position)),
          record.mesh_name ?? null,
          record.created_at ?? record.updated_at,
          record.updated_at,
        ],
      );

      for (const c of record.comments) {
        await tx.query(
          `INSERT INTO comments (id, annotation_id, author_id, content, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [c.id, record.id, c.authorId, c.content, c.createdAt],
        );
      }

      await this.insertAuditWithTx(tx, audit);
    });
  }

  /**
   * Atomic Compare-And-Swap (`WHERE id = $1 AND version = $2`) inside a transaction
   * alongside the 7-day operational audit log insert.
   */
  public async updateIfVersion(
    id: string,
    expectedVersion: number,
    updatedRow: InternalDbAnnotationRecord,
    audit: OperationalAuditLogEntry,
  ): Promise<boolean> {
    try {
      return await this.db.transaction(async (tx) => {
        const updateRes = await tx.query(
          `UPDATE annotations
           SET status = $3,
               position = $4::jsonb,
               normal = $5::jsonb,
               camera_state = $6::jsonb,
               version = version + 1,
               updated_at = $7
           WHERE id = $1 AND version = $2`,
          [
            id,
            expectedVersion,
            updatedRow.status,
            JSON.stringify(updatedRow.position),
            JSON.stringify(updatedRow.normal),
            JSON.stringify(updatedRow.camera_state ?? defaultCameraState(updatedRow.position)),
            updatedRow.updated_at,
          ],
        );

        if (updateRes.rowCount !== 1) {
          return false;
        }

        if (audit.outcome === 'COMMENTED') {
          const latestComment = updatedRow.comments[updatedRow.comments.length - 1];
          if (latestComment) {
            await tx.query(
              `INSERT INTO comments (id, annotation_id, author_id, content, created_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (id) DO NOTHING`,
              [latestComment.id, id, latestComment.authorId, latestComment.content, latestComment.createdAt],
            );
          }
        }

        await this.insertAuditWithTx(tx, audit);
        return true;
      });
    } catch (err) {
      if (isPgErrorCode(err, '22P02') && !isValidUuid(id)) {
        return false;
      }
      throw err;
    }
  }

  public async deleteById(id: string, audit: OperationalAuditLogEntry): Promise<boolean> {
    if (!isValidUuid(id)) {
      return false;
    }
    try {
      return await this.db.transaction(async (tx) => {
        const delRes = await tx.query(`DELETE FROM annotations WHERE id = $1::uuid`, [id]);
        if (delRes.rowCount !== 1) {
          return false;
        }
        await this.insertAuditWithTx(tx, audit);
        return true;
      });
    } catch (err) {
      if (isPgErrorCode(err, '22P02')) {
        return false;
      }
      throw err;
    }
  }

  public async bulkReplaceOrInsert(
    modelId: string,
    records: InternalDbAnnotationRecord[],
    audits: OperationalAuditLogEntry[],
  ): Promise<void> {
    // 1. Pre-validate UUID syntax across all records and nested comments before touching PostgreSQL
    // so legacy non-UUID exports (e.g. `ann-1`, `user-ui-hieu`) return clean 422 itemErrors instead of 500 (22P02).
    const uuidErrors: ImportItemError[] = [];
    if (records.length > 0 && !isValidUuid(modelId)) {
      uuidErrors.push({
        index: -1,
        annotationId: '',
        reasonCode: 'INVALID_UUID',
        message: `Target modelId "${modelId}" is not a valid UUID.`,
      });
    }
    for (const [index, r] of records.entries()) {
      if (!isValidUuid(r.id)) {
        uuidErrors.push({
          index,
          annotationId: r.id,
          reasonCode: 'INVALID_UUID',
          message: `Annotation id "${r.id}" must be a valid UUID for PostgreSQL persistence.`,
        });
      }
      if (!isValidUuid(r.model_id)) {
        uuidErrors.push({
          index,
          annotationId: r.id,
          reasonCode: 'INVALID_UUID',
          message: `Annotation modelId "${r.model_id}" must be a valid UUID for PostgreSQL persistence.`,
        });
      }
      if (!isValidUuid(r.author_id)) {
        uuidErrors.push({
          index,
          annotationId: r.id,
          reasonCode: 'INVALID_UUID',
          message: `Annotation authorId "${r.author_id}" must be a valid UUID for PostgreSQL persistence.`,
        });
      }
      for (const c of r.comments) {
        if (!isValidUuid(c.id)) {
          uuidErrors.push({
            index,
            annotationId: r.id,
            reasonCode: 'INVALID_UUID',
            message: `Comment id "${c.id}" must be a valid UUID for PostgreSQL persistence.`,
          });
        }
        if (!isValidUuid(c.authorId)) {
          uuidErrors.push({
            index,
            annotationId: r.id,
            reasonCode: 'INVALID_UUID',
            message: `Comment "${c.id}" authorId "${c.authorId}" must be a valid UUID for PostgreSQL persistence.`,
          });
        }
      }
    }
    if (uuidErrors.length > 0) {
      throw new ImportPersistenceValidationError(uuidErrors);
    }

    // Each comment id maps to one row, so a repeated id would silently drop or overwrite a comment that
    // domain validation already counted (e.g. the >= 10 char one a RESOLVED annotation relies on).
    // PostgreSQL UUIDs are case-insensitive, hence the lowercase comparison.
    const batchCommentIds = new Set<string>();
    const duplicateCommentErrors: ImportItemError[] = [];
    for (const [index, r] of records.entries()) {
      for (const c of r.comments) {
        const commentId = c.id.toLowerCase();
        if (batchCommentIds.has(commentId)) {
          duplicateCommentErrors.push({
            index,
            annotationId: r.id,
            reasonCode: 'DUPLICATE_COMMENT_ID',
            message: `Comment id "${c.id}" appears more than once in the import file.`,
          });
        }
        batchCommentIds.add(commentId);
      }
    }
    if (duplicateCommentErrors.length > 0) {
      throw new ImportPersistenceValidationError(duplicateCommentErrors);
    }

    let currentIndex = -1;
    let currentAnnotationId = '';

    try {
      await this.db.transaction(async (tx) => {
        // 2. Verify every referenced user UUID exists in ONE batch query so missing author FKs
        // return clean 422 UNKNOWN_AUTHOR_ID itemErrors (rolling back atomically instead of leaking 23503).
        if (records.length > 0) {
          const referencedUserIds = new Set<string>();
          for (const r of records) {
            referencedUserIds.add(r.author_id);
            for (const c of r.comments) {
              referencedUserIds.add(c.authorId);
            }
          }
          const userIdList = Array.from(referencedUserIds);
          const usersRes = await tx.query<{ id: string }>(
            `SELECT id FROM users WHERE id = ANY($1::uuid[])`,
            [userIdList],
          );
          const existingUserIds = new Set(usersRes.rows.map((row) => row.id.toLowerCase()));

          const missingAuthorErrors: ImportItemError[] = [];
          for (const [index, r] of records.entries()) {
            if (!existingUserIds.has(r.author_id.toLowerCase())) {
              missingAuthorErrors.push({
                index,
                annotationId: r.id,
                reasonCode: 'UNKNOWN_AUTHOR_ID',
                message: `Annotation authorId "${r.author_id}" does not exist in users.`,
              });
            }
            for (const c of r.comments) {
              if (!existingUserIds.has(c.authorId.toLowerCase())) {
                missingAuthorErrors.push({
                  index,
                  annotationId: r.id,
                  reasonCode: 'UNKNOWN_AUTHOR_ID',
                  message: `Comment "${c.id}" authorId "${c.authorId}" does not exist in users.`,
                });
              }
            }
          }
          if (missingAuthorErrors.length > 0) {
            throw new ImportPersistenceValidationError(missingAuthorErrors);
          }
        }

        // 3. A comment id stored under another annotation must fail the batch, never be skipped or moved.
        if (batchCommentIds.size > 0) {
          const ownersRes = await tx.query<{ id: string; annotation_id: string }>(
            `SELECT id, annotation_id FROM comments WHERE id = ANY($1::uuid[])`,
            [Array.from(batchCommentIds)],
          );
          const ownerByCommentId = new Map(
            ownersRes.rows.map((row) => [row.id.toLowerCase(), row.annotation_id.toLowerCase()] as const),
          );
          const foreignCommentErrors: ImportItemError[] = [];
          for (const [index, r] of records.entries()) {
            for (const c of r.comments) {
              const owner = ownerByCommentId.get(c.id.toLowerCase());
              if (owner !== undefined && owner !== r.id.toLowerCase()) {
                foreignCommentErrors.push(foreignCommentError(index, r.id, c.id));
              }
            }
          }
          if (foreignCommentErrors.length > 0) {
            throw new ImportPersistenceValidationError(foreignCommentErrors);
          }
        }

        for (const [index, r] of records.entries()) {
          currentIndex = index;
          currentAnnotationId = r.id;
          // Defense in depth for the service-level checks: never let an import touch another model's
          // row or move a version backwards (also catches a concurrent PATCH between check and write).
          const upsertRes = await tx.query(
            `INSERT INTO annotations (
               id, model_id, author_id, status, version, position, normal, camera_state, mesh_name, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               version = EXCLUDED.version,
               position = EXCLUDED.position,
               normal = EXCLUDED.normal,
               camera_state = EXCLUDED.camera_state,
               mesh_name = EXCLUDED.mesh_name,
               updated_at = EXCLUDED.updated_at
             WHERE annotations.model_id = EXCLUDED.model_id AND annotations.version < EXCLUDED.version`,
            [
              r.id,
              r.model_id,
              r.author_id,
              r.status,
              r.version,
              JSON.stringify(r.position),
              JSON.stringify(r.normal),
              JSON.stringify(r.camera_state ?? defaultCameraState(r.position)),
              r.mesh_name ?? null,
              r.created_at ?? r.updated_at,
              r.updated_at,
            ],
          );
          if (upsertRes.rowCount !== 1) {
            throw new ImportVersionGuardError(
              r.id,
              `Import aborted: annotation "${r.id}" belongs to another model or was modified concurrently (version guard).`,
            );
          }

          for (const c of r.comments) {
            const commentUpsertRes = await tx.query(
              `INSERT INTO comments (id, annotation_id, author_id, content, created_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (id) DO UPDATE SET
                 author_id = EXCLUDED.author_id,
                 content = EXCLUDED.content,
                 created_at = EXCLUDED.created_at
               WHERE comments.annotation_id = EXCLUDED.annotation_id`,
              [c.id, r.id, c.authorId, c.content, c.createdAt],
            );
            // 0 rows: another annotation claimed this id after the ownership check above.
            if (commentUpsertRes.rowCount !== 1) {
              throw new ImportPersistenceValidationError([foreignCommentError(index, r.id, c.id)]);
            }
          }
        }

        for (const audit of audits) {
          await this.insertAuditWithTx(tx, audit);
        }
      });
    } catch (err) {
      if (err instanceof ImportVersionGuardError || err instanceof ImportPersistenceValidationError) {
        throw err;
      }
      // Defense in depth: catch raw PG 22P02 (invalid UUID syntax) or 23503 (FK violation during race)
      if (isPgErrorCode(err, '22P02')) {
        throw new ImportPersistenceValidationError([
          {
            index: currentIndex,
            annotationId: currentAnnotationId,
            reasonCode: 'INVALID_UUID',
            message: 'Import payload contains an identifier with invalid UUID syntax.',
          },
        ]);
      }
      if (isPgErrorCode(err, '23503')) {
        throw new ImportPersistenceValidationError([
          {
            index: currentIndex,
            annotationId: currentAnnotationId,
            reasonCode: 'UNKNOWN_AUTHOR_ID',
            message: 'Import references a user or model foreign key that does not exist.',
          },
        ]);
      }
      throw err;
    }
  }

  public async appendAuditLog(audit: OperationalAuditLogEntry): Promise<void> {
    await this.insertAuditWithTx(this.db, audit);
  }

  /**
   * Synchronous `AnnotationRepositoryPort` compatibility method.
   * PostgreSQL is the authoritative source of operational audit logs (no uncommitted in-RAM cache
   * is retained here). Use `listAuditLogsFromDb(now)` or `getOperationalTelemetryFromDb(now)` for
   * SQL-backed queries.
   */
  public getAuditLogs(): ReadonlyArray<OperationalAuditLogEntry> {
    return EMPTY_AUDIT_LOGS;
  }

  /**
   * Queries non-expired operational audit logs directly from PostgreSQL (`expires_at > $1`).
   */
  public async listAuditLogsFromDb(now: Date = new Date()): Promise<OperationalAuditLogEntry[]> {
    const res = await this.db.query<RawPgAuditLogRow>(
      `SELECT
         event_id,
         annotation_id,
         actor_id,
         outcome,
         expected_version,
         actual_version,
         created_at,
         expires_at
       FROM operational_audit_logs
       WHERE expires_at > $1::timestamptz
       ORDER BY created_at ASC, event_id ASC`,
      [now.toISOString()],
    );
    return res.rows.map(mapAuditLogRow);
  }

  /**
   * [A10] Computes 7-day operational telemetry and ADR-001 (>8% conflict rate) directly in SQL
   * over `operational_audit_logs WHERE expires_at > $1::timestamptz`.
   */
  public async getOperationalTelemetryFromDb(now: Date = new Date()): Promise<OperationalTelemetryDto> {
    const res = await this.db.query<RawPgTelemetryRow>(
      `SELECT
         COUNT(*)::int AS total_audit_events,
         COUNT(*) FILTER (WHERE outcome = 'UPDATED')::int AS updated_count,
         COUNT(*) FILTER (WHERE outcome = 'CONCURRENCY_CONFLICT')::int AS conflict_count,
         COUNT(*) FILTER (WHERE outcome = 'INVARIANT_VIOLATION')::int AS invariant_violation_count
       FROM operational_audit_logs
       WHERE expires_at > $1::timestamptz`,
      [now.toISOString()],
    );
    const row = res.rows[0];
    const totalAuditEvents = Number(row?.total_audit_events ?? 0);
    const updatedCount = Number(row?.updated_count ?? 0);
    const conflictCount = Number(row?.conflict_count ?? 0);
    const invariantViolationCount = Number(row?.invariant_violation_count ?? 0);

    const totalPatchAttempts = updatedCount + conflictCount + invariantViolationCount;
    const conflictRate = totalPatchAttempts > 0 ? conflictCount / totalPatchAttempts : 0;
    const conflictRatePercent = Math.round(conflictRate * 10_000) / 100;

    return {
      windowDays: OPERATIONAL_LOG_TTL_DAYS,
      totalAuditEvents,
      totalPatchAttempts,
      updatedCount,
      conflictCount,
      invariantViolationCount,
      conflictRate,
      conflictRatePercent,
      adr001Threshold: ADR_001_CONFLICT_RATE_THRESHOLD,
      adr001ReviewTriggered: conflictRate > ADR_001_CONFLICT_RATE_THRESHOLD,
      generatedAt: now.toISOString(),
    };
  }

  public async purgeExpiredAuditLogs(now: Date): Promise<number> {
    const res = await this.db.query(
      `DELETE FROM operational_audit_logs WHERE expires_at <= $1::timestamptz`,
      [now.toISOString()],
    );
    return res.rowCount;
  }

  private async insertAuditWithTx(
    executor: Pick<SqlExecutorPort, 'query'>,
    audit: OperationalAuditLogEntry,
  ): Promise<void> {
    await executor.query(
      `INSERT INTO operational_audit_logs (
         event_id, annotation_id, actor_id, outcome, expected_version, actual_version, created_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
      [
        audit.eventId,
        audit.annotationId,
        audit.actorId,
        audit.outcome,
        audit.expectedVersion,
        audit.actualVersion,
        audit.createdAt,
        audit.expiresAt,
      ],
    );
  }
}
