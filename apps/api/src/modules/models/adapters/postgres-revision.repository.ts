import { type ModelRevisionScope } from '@spriter/shared';
import { type SqlExecutorPort } from '../../../db/pg-executor.ts';
import {
  getPgErrorConstraint,
  isPgErrorCode,
  isValidUuid,
  normalizePgTimestamp,
} from '../../../db/seed-constants.ts';
import {
  type InternalDbModelRevisionRecord,
  type ModelRevisionRepositoryPort,
  RevisionAnnotationMissingError,
} from '../domain/ports.ts';

interface RawPgRevisionRow {
  id: string;
  model_id: string;
  source_model_id: string | null;
  revision_number: number | string;
  scope: ModelRevisionScope;
  summary: string;
  author_id: string;
  author_name: string | null;
  created_at: Date | string;
  links: Array<{ annotationId: string; sourceAnnotationId: string | null }>;
}

function mapRevisionRow(row: RawPgRevisionRow): InternalDbModelRevisionRecord {
  const sourceIds = row.links.flatMap((l) => (l.sourceAnnotationId ? [l.sourceAnnotationId] : []));
  // Source ids are paired with addressed ids by index, so a partial list would be misleading.
  const hasEverySource = sourceIds.length > 0 && sourceIds.length === row.links.length;
  return {
    id: row.id,
    model_id: row.model_id,
    ...(row.source_model_id ? { source_model_id: row.source_model_id } : {}),
    revision_number: Number(row.revision_number),
    scope: row.scope,
    summary: row.summary,
    author_id: row.author_id,
    ...(row.author_name !== null ? { author_name: row.author_name } : {}),
    addressed_annotation_ids: row.links.map((l) => l.annotationId),
    ...(hasEverySource ? { source_annotation_ids: sourceIds } : {}),
    created_at: normalizePgTimestamp(row.created_at) ?? new Date(0).toISOString(),
  };
}

export class PostgresModelRevisionRepository implements ModelRevisionRepositoryPort {
  private readonly db: SqlExecutorPort;

  constructor(db: SqlExecutorPort) {
    this.db = db;
  }

  public async listByModel(modelId: string): Promise<InternalDbModelRevisionRecord[]> {
    if (!isValidUuid(modelId)) {
      return [];
    }
    const res = await this.db.query<RawPgRevisionRow>(
      `SELECT
         r.id, r.model_id, r.source_model_id, r.revision_number, r.scope, r.summary,
         r.author_id, u.name AS author_name, r.created_at,
         COALESCE(
           (
             SELECT json_agg(
               json_build_object(
                 'annotationId', ra.annotation_id,
                 'sourceAnnotationId', ra.source_annotation_id
               ) ORDER BY ra.annotation_id
             )
             FROM model_revision_annotations ra
             WHERE ra.revision_id = r.id
           ),
           '[]'::json
         ) AS links
       FROM model_revisions r
       LEFT JOIN users u ON u.id = r.author_id
       WHERE r.model_id = $1::uuid
       ORDER BY r.created_at DESC, r.revision_number DESC, r.id ASC`,
      [modelId],
    );
    return res.rows.map(mapRevisionRow);
  }

  public async getMaxRevisionNumber(modelIds: readonly string[]): Promise<number> {
    const validIds = modelIds.filter(isValidUuid);
    if (validIds.length === 0) {
      return 0;
    }
    const res = await this.db.query<{ max_revision: number | string }>(
      `SELECT COALESCE(MAX(revision_number), 0) AS max_revision
       FROM model_revisions
       WHERE model_id = ANY($1::uuid[])`,
      [validIds],
    );
    return Number(res.rows[0]?.max_revision ?? 0);
  }

  public async save(record: InternalDbModelRevisionRecord): Promise<void> {
    const { addressed_annotation_ids: annotationIds, source_annotation_ids: sourceIds } = record;
    if (sourceIds && sourceIds.length !== annotationIds.length) {
      throw new Error('source_annotation_ids must match addressed_annotation_ids by index.');
    }
    const uuids = [
      record.id,
      record.model_id,
      record.author_id,
      ...(record.source_model_id !== undefined ? [record.source_model_id] : []),
      ...annotationIds,
      ...(sourceIds ?? []),
    ];
    const invalid = uuids.find((id) => !isValidUuid(id));
    if (invalid !== undefined) {
      throw new Error(`Model revision contains an invalid UUID: "${invalid}".`);
    }

    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO model_revisions (
             id, model_id, source_model_id, revision_number, scope, summary, author_id, created_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8::timestamptz)`,
          [
            record.id,
            record.model_id,
            record.source_model_id ?? null,
            record.revision_number,
            record.scope,
            record.summary,
            record.author_id,
            record.created_at,
          ],
        );
        if (annotationIds.length > 0) {
          await tx.query(
            `INSERT INTO model_revision_annotations (revision_id, annotation_id, source_annotation_id)
             SELECT $1::uuid, link.annotation_id, link.source_annotation_id
             FROM unnest($2::uuid[], $3::uuid[]) AS link(annotation_id, source_annotation_id)`,
            [record.id, annotationIds, sourceIds ?? annotationIds.map(() => null)],
          );
        }
      });
    } catch (err) {
      // An annotation was deleted between the service's checks and this insert.
      if (
        isPgErrorCode(err, '23503') &&
        getPgErrorConstraint(err)?.startsWith('model_revision_annotations_')
      ) {
        throw new RevisionAnnotationMissingError();
      }
      throw err;
    }
  }
}
