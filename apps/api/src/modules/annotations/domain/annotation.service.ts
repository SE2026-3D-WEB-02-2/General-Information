import { randomUUID } from 'node:crypto';
import {
  ADR_001_CONFLICT_RATE_THRESHOLD,
  ALLOWED_TRANSITIONS,
  type AnnotationDomainSnapshot,
  type AnnotationStatus,
  type CameraState,
  type CommentSummary,
  type CreateAnnotationRequestDto,
  type CreateCommentRequestDto,
  type ExportFileV1,
  type ImportAnnotationsRequestDto,
  type ImportItemError,
  type ListAnnotationsQueryDto,
  type OperationalTelemetryDto,
  type PaginatedAnnotationsResponseDto,
  type UserRole,
  type Vec3,
  canActorModifyAnnotation,
  evaluateAnnotationMutation,
  validateExportPayload,
  validateSurfacePick,
  validateUnitNormal,
  validateVec3,
} from '@spriter/shared';
import {
  type AnnotationRepositoryPort,
  type ClockPort,
  ImportPersistenceValidationError,
  ImportVersionGuardError,
  type InternalDbAnnotationRecord,
  OPERATIONAL_LOG_TTL_DAYS,
  type OperationalAuditLogEntry,
  type RealtimePublisherPort,
} from './ports.ts';

export { OPERATIONAL_LOG_TTL_DAYS, type InternalDbAnnotationRecord, type OperationalAuditLogEntry };

const MAX_COMMENT_CAS_ATTEMPTS = 3;
const EXPORT_PAGE_SIZE = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_MESH_NAME_LENGTH = 255; // annotations.mesh_name is VARCHAR(255)

/** `null` is tolerated as "no mesh name", like the nullable column. */
function isValidMeshName(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.length <= MAX_MESH_NAME_LENGTH)
  );
}

function isValidCameraState(value: unknown): value is CameraState {
  if (typeof value !== 'object' || value === null) return false;
  const { position, target } = value as Record<string, unknown>;
  return validateVec3(position) && validateVec3(target);
}

function isSameVec3(a: Vec3, b: Vec3): boolean {
  return a.every((component, i) => component === b[i]);
}

/** Canonical form of an already validated timestamp, so every ISO variant is safe for PostgreSQL. */
function toCanonicalTimestamp(value: string): string {
  return new Date(value).toISOString();
}

/** Same order as the persisted thread (`ORDER BY created_at ASC, id ASC`). */
function compareComments(a: CommentSummary, b: CommentSummary): number {
  const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (byTime !== 0) return byTime;
  const [idA, idB] = [a.id.toLowerCase(), b.id.toLowerCase()];
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

export type CreateAnnotationOutcome =
  | { status: 'OK'; snapshot: AnnotationDomainSnapshot }
  | { status: 'MODEL_NOT_FOUND' }
  | { status: 'INVALID_INPUT'; errorCode: string; message: string };

export type AddCommentOutcome =
  | { status: 'OK'; snapshot: AnnotationDomainSnapshot }
  | { status: 'NOT_FOUND' }
  | { status: 'INVALID_INPUT'; errorCode: string; message: string }
  | {
      status: 'CONCURRENCY_CONFLICT';
      statusCode: 409;
      errorCode: 'CONCURRENCY_CONFLICT';
      currentVersion: number;
      serverSnapshot: AnnotationDomainSnapshot;
      message: string;
    };

export type UpdateAnnotationOutcome =
  | { status: 'OK'; snapshot: AnnotationDomainSnapshot }
  | { status: 'NOT_FOUND' }
  | { status: 'FORBIDDEN'; message: string }
  | { status: 'INVALID_INPUT'; errorCode: 'VALIDATION_FAILED'; message: string }
  | { status: 'INVARIANT_VIOLATED'; reasonCode: string; message: string }
  | {
      status: 'CONCURRENCY_CONFLICT';
      currentVersion: number;
      serverSnapshot: AnnotationDomainSnapshot;
    };

export type DeleteAnnotationOutcome =
  | { status: 'OK'; deletedId: string }
  | { status: 'NOT_FOUND' }
  | { status: 'FORBIDDEN'; message: string };

export type ImportAnnotationsOutcome =
  | { status: 'OK'; importedCount: number; annotations: AnnotationDomainSnapshot[] }
  | { status: 'MODEL_NOT_FOUND' }
  | { status: 'FORBIDDEN'; message: string }
  | { status: 'CONCURRENCY_CONFLICT'; message: string }
  | {
      status: 'HASH_MISMATCH';
      expectedFileHash: string;
      actualFileHash: string;
    }
  | {
      status: 'VALIDATION_FAILED';
      itemErrors: ImportItemError[];
    };

export type RoomJoinSyncOutcome =
  | { status: 'MODEL_NOT_FOUND' }
  | {
      status: 'OK';
      missedAnnotations?: AnnotationDomainSnapshot[];
      deletedAnnotationIds: string[];
    };

export class AnnotationService {
  private readonly repo: AnnotationRepositoryPort;
  private readonly clock: ClockPort;
  private readonly realtime: RealtimePublisherPort;

  constructor(
    repo: AnnotationRepositoryPort,
    clock?: ClockPort,
    realtime?: RealtimePublisherPort,
  ) {
    this.repo = repo;
    this.clock = clock ?? { now: () => new Date() };
    this.realtime = realtime ?? { publishToModelRoom: () => {} };
  }

  public getOperationalLogs(): ReadonlyArray<OperationalAuditLogEntry> {
    return this.repo.getAuditLogs();
  }

  public async purgeExpiredOperationalLogs(): Promise<number> {
    return this.repo.purgeExpiredAuditLogs(this.clock.now());
  }

  /**
   * [A10] Computes operational telemetry and evaluates ADR-001 architecture review threshold (> 8% conflict rate).
   */
  public getOperationalTelemetry(): OperationalTelemetryDto {
    const nowMs = this.clock.now().getTime();
    const activeLogs = this.repo
      .getAuditLogs()
      .filter((entry) => Date.parse(entry.expiresAt) > nowMs);

    let updatedCount = 0;
    let conflictCount = 0;
    let invariantViolationCount = 0;

    for (const log of activeLogs) {
      if (log.outcome === 'UPDATED') updatedCount++;
      else if (log.outcome === 'CONCURRENCY_CONFLICT') conflictCount++;
      else if (log.outcome === 'INVARIANT_VIOLATION') invariantViolationCount++;
    }

    const totalPatchAttempts = updatedCount + conflictCount + invariantViolationCount;
    const conflictRate = totalPatchAttempts > 0 ? conflictCount / totalPatchAttempts : 0;
    const conflictRatePercent = Math.round(conflictRate * 10_000) / 100;

    return {
      windowDays: OPERATIONAL_LOG_TTL_DAYS,
      totalAuditEvents: activeLogs.length,
      totalPatchAttempts,
      updatedCount,
      conflictCount,
      invariantViolationCount,
      conflictRate,
      conflictRatePercent,
      adr001Threshold: ADR_001_CONFLICT_RATE_THRESHOLD,
      adr001ReviewTriggered: conflictRate > ADR_001_CONFLICT_RATE_THRESHOLD,
      generatedAt: this.clock.now().toISOString(),
    };
  }

  /**
   * [A10] Async operational telemetry entrypoint: delegates to live SQL aggregation when the
   * configured repository provides `getOperationalTelemetryFromDb` (PostgreSQL mode) and falls
   * back to synchronous in-memory aggregation otherwise.
   */
  public async getOperationalTelemetryAsync(): Promise<OperationalTelemetryDto> {
    if (typeof this.repo.getOperationalTelemetryFromDb === 'function') {
      return this.repo.getOperationalTelemetryFromDb(this.clock.now());
    }
    return this.getOperationalTelemetry();
  }

  private toDomainSnapshot(row: InternalDbAnnotationRecord): AnnotationDomainSnapshot {
    // Information Hiding: strips `internal_storage_bucket_token` and maps DB snake_case to domain contract
    return {
      id: row.id,
      modelId: row.model_id,
      authorId: row.author_id,
      authorName: row.author_name,
      status: row.status,
      version: row.version,
      position: [...row.position] as Vec3,
      normal: [...row.normal] as Vec3,
      cameraState: row.camera_state
        ? {
            position: [...row.camera_state.position] as Vec3,
            target: [...row.camera_state.target] as Vec3,
          }
        : {
            position: [0, 0, 5],
            target: [...row.position] as Vec3,
          },
      meshName: row.mesh_name,
      comments: row.comments.map((c) => ({ ...c })),
      createdAt: row.created_at ?? row.updated_at,
      updatedAt: row.updated_at,
    };
  }

  private buildOperationalLog(
    annotationId: string,
    actorId: string,
    outcome: OperationalAuditLogEntry['outcome'],
    expectedVersion: number,
    actualVersion: number,
  ): OperationalAuditLogEntry {
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + OPERATIONAL_LOG_TTL_DAYS * 24 * 60 * 60 * 1000);
    return {
      eventId: `${annotationId}-${now.getTime()}-${randomUUID().slice(0, 8)}`,
      annotationId,
      actorId,
      outcome,
      expectedVersion,
      actualVersion,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
  }

  public async listAnnotations(
    modelId: string,
    query: ListAnnotationsQueryDto = {},
  ): Promise<PaginatedAnnotationsResponseDto> {
    const requestedLimit = query.limit ?? DEFAULT_LIST_LIMIT;
    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), MAX_LIST_LIMIT)
      : DEFAULT_LIST_LIMIT;
    const { rows, nextCursor, totalCount } = await this.repo.listByModel(modelId, {
      status: query.status,
      cursor: query.cursor,
      limit,
      updatedAfter: query.updatedAfter ? toCanonicalTimestamp(query.updatedAfter) : undefined,
    });
    return {
      items: rows.map((r) => this.toDomainSnapshot(r)),
      nextCursor,
      totalCount,
      serverTime: this.clock.now().toISOString(),
    };
  }

  public async createAnnotation(
    modelId: string,
    actorId: string,
    dto: CreateAnnotationRequestDto,
    actorName?: string,
  ): Promise<CreateAnnotationOutcome> {
    const model = await this.repo.findModelById(modelId);
    if (!model) {
      return { status: 'MODEL_NOT_FOUND' };
    }

    const pickCheck = validateSurfacePick({
      position: dto?.position,
      normal: dto?.normal,
      cameraState: dto?.cameraState,
      meshName: dto?.meshName,
    });
    if (!pickCheck.valid) {
      const isNonUnitNormal =
        validateVec3(dto?.position) &&
        validateVec3(dto?.normal) &&
        !validateUnitNormal(dto.normal);
      return {
        status: 'INVALID_INPUT',
        errorCode: isNonUnitNormal ? 'INVALID_UNIT_NORMAL_VECTOR' : 'VALIDATION_FAILED',
        message: pickCheck.error ?? 'Invalid spatial anchor',
      };
    }
    if (!isValidMeshName(dto.meshName)) {
      return {
        status: 'INVALID_INPUT',
        errorCode: 'VALIDATION_FAILED',
        message: `meshName must be a string of at most ${MAX_MESH_NAME_LENGTH} characters.`,
      };
    }
    if (typeof dto?.initialComment !== 'string' || dto.initialComment.trim().length === 0) {
      return {
        status: 'INVALID_INPUT',
        errorCode: 'VALIDATION_FAILED',
        message: 'initialComment is required when creating an annotation.',
      };
    }

    const nowIso = this.clock.now().toISOString();
    const id = randomUUID();
    const initialComment: CommentSummary = {
      id: randomUUID(),
      annotationId: id,
      authorId: actorId,
      ...(actorName ? { authorName: actorName } : {}),
      content: dto.initialComment.trim(),
      createdAt: nowIso,
    };

    const record: InternalDbAnnotationRecord = {
      id,
      model_id: modelId,
      author_id: actorId,
      ...(actorName ? { author_name: actorName } : {}),
      status: 'OPEN',
      version: 1,
      position: [...dto.position] as Vec3,
      normal: [...dto.normal] as Vec3,
      camera_state: {
        position: [...dto.cameraState.position] as Vec3,
        target: [...dto.cameraState.target] as Vec3,
      },
      mesh_name: dto.meshName ?? undefined,
      comments: [initialComment],
      created_at: nowIso,
      updated_at: nowIso,
    };

    const audit = this.buildOperationalLog(id, actorId, 'CREATED', 0, 1);
    await this.repo.insert(record, audit);
    const snapshot = this.toDomainSnapshot(record);

    this.realtime.publishToModelRoom(modelId, {
      type: 'annotation:created',
      eventId: audit.eventId,
      modelId,
      emittedAt: nowIso,
      annotation: snapshot,
    });

    return { status: 'OK', snapshot };
  }

  public async addComment(
    annotationId: string,
    actorId: string,
    dto: CreateCommentRequestDto,
    actorName?: string,
  ): Promise<AddCommentOutcome> {
    const commentId = randomUUID();

    for (let attempt = 1; attempt <= MAX_COMMENT_CAS_ATTEMPTS; attempt++) {
      const current = await this.repo.findById(annotationId);
      if (!current) {
        return { status: 'NOT_FOUND' };
      }
      if (current.status === 'ARCHIVED') {
        return {
          status: 'INVALID_INPUT',
          errorCode: 'ANNOTATION_ARCHIVED_IMMUTABLE',
          message: 'Cannot comment on an archived annotation.',
        };
      }
      if (typeof dto?.content !== 'string' || dto.content.trim().length === 0) {
        return {
          status: 'INVALID_INPUT',
          errorCode: 'VALIDATION_FAILED',
          message: 'Comment content cannot be empty.',
        };
      }

      const nowIso = this.clock.now().toISOString();
      const newComment: CommentSummary = {
        id: commentId,
        annotationId,
        authorId: actorId,
        ...(actorName ? { authorName: actorName } : {}),
        content: dto.content.trim(),
        createdAt: nowIso,
      };
      const nextVersion = current.version + 1;
      const updatedRow: InternalDbAnnotationRecord = {
        ...current,
        version: nextVersion,
        comments: [...current.comments, newComment],
        updated_at: nowIso,
      };
      const audit = this.buildOperationalLog(
        annotationId,
        actorId,
        'COMMENTED',
        current.version,
        nextVersion,
      );

      const committed = await this.repo.updateIfVersion(
        annotationId,
        current.version,
        updatedRow,
        audit,
      );

      if (committed) {
        const snapshot = this.toDomainSnapshot(updatedRow);
        this.realtime.publishToModelRoom(current.model_id, {
          type: 'comment:created',
          eventId: audit.eventId,
          modelId: current.model_id,
          emittedAt: nowIso,
          annotationId,
          previousVersion: current.version,
          annotationVersion: nextVersion,
          comment: newComment,
        });

        return { status: 'OK', snapshot };
      }
    }

    // All bounded CAS retries exhausted — re-fetch authoritative state and return 409 (never emit comment:created).
    const latest = await this.repo.findById(annotationId);
    if (!latest) {
      return { status: 'NOT_FOUND' };
    }
    if (latest.status === 'ARCHIVED') {
      return {
        status: 'INVALID_INPUT',
        errorCode: 'ANNOTATION_ARCHIVED_IMMUTABLE',
        message: 'Cannot comment on an archived annotation.',
      };
    }

    return {
      status: 'CONCURRENCY_CONFLICT',
      statusCode: 409,
      errorCode: 'CONCURRENCY_CONFLICT',
      currentVersion: latest.version,
      serverSnapshot: this.toDomainSnapshot(latest),
      message:
        'Annotation was modified concurrently while adding comment. Inspect serverSnapshot and retry.',
    };
  }

  private findPatchInputError(command: {
    status?: unknown;
    position?: unknown;
    cameraState?: unknown;
  }): string | null {
    const { status, position, cameraState } = command;
    if (
      status !== undefined &&
      (typeof status !== 'string' || !Object.hasOwn(ALLOWED_TRANSITIONS, status))
    ) {
      return `status must be one of ${Object.keys(ALLOWED_TRANSITIONS).join(', ')}.`;
    }
    if (position !== undefined && !validateVec3(position)) {
      return 'position must be a finite [x, y, z] tuple.';
    }
    if (cameraState !== undefined && !isValidCameraState(cameraState)) {
      return 'cameraState must contain finite [x, y, z] position and target tuples.';
    }
    return null;
  }

  public async updateWithConcurrencyControl(
    id: string,
    actorId: string,
    command: {
      expectedVersion: number;
      status?: AnnotationStatus;
      position?: Vec3;
      normal?: Vec3;
      cameraState?: CameraState;
    },
    actorRole: UserRole = 'REVIEWER',
  ): Promise<UpdateAnnotationOutcome> {
    const current = await this.repo.findById(id);
    if (!current) {
      return { status: 'NOT_FOUND' };
    }

    // Untrusted input: reject malformed fields before they reach the policy or a JSONB column.
    // A bad `normal` is left to the shared policy, which reports 422 INVALID_UNIT_NORMAL_VECTOR.
    const inputError = this.findPatchInputError(command);
    if (inputError) {
      return { status: 'INVALID_INPUT', errorCode: 'VALIDATION_FAILED', message: inputError };
    }

    // 0. RBAC Permission Gate (from @spriter/shared)
    if (command.status === 'ARCHIVED') {
      const canArchive = canActorModifyAnnotation(
        { id: actorId, role: actorRole },
        { authorId: current.author_id },
        'ARCHIVE',
      );
      if (!canArchive) {
        return {
          status: 'FORBIDDEN',
          message: 'Only the annotation author or a PROJECT_LEAD can archive an annotation.',
        };
      }
    }

    // 1. Optimistic Concurrency Pre-Check
    if (current.version !== command.expectedVersion) {
      const serverSnapshot = this.toDomainSnapshot(current);
      const conflictAudit = this.buildOperationalLog(
        id,
        actorId,
        'CONCURRENCY_CONFLICT',
        command.expectedVersion,
        current.version,
      );
      await this.repo.appendAuditLog(conflictAudit);
      return {
        status: 'CONCURRENCY_CONFLICT',
        currentVersion: current.version,
        serverSnapshot,
      };
    }

    // 2. Authoritative Domain Invariant Check (uses shared pure policy)
    const policyResult = evaluateAnnotationMutation(this.toDomainSnapshot(current), {
      status: command.status,
      position: command.position,
      normal: command.normal,
    });

    if (!policyResult.allowed) {
      const violationAudit = this.buildOperationalLog(
        id,
        actorId,
        'INVARIANT_VIOLATION',
        command.expectedVersion,
        current.version,
      );
      await this.repo.appendAuditLog(violationAudit);
      return {
        status: 'INVARIANT_VIOLATED',
        reasonCode: policyResult.reasonCode ?? 'INVARIANT_VIOLATION',
        message: policyResult.message ?? 'Domain invariant check failed.',
      };
    }

    // 3. Atomic Version Increment & State Commit
    const nowIso = this.clock.now().toISOString();
    const nextVersion = current.version + 1;
    const updatedRow: InternalDbAnnotationRecord = {
      ...current,
      status: command.status ?? current.status,
      position: command.position ?? current.position,
      normal: command.normal ?? current.normal,
      camera_state: command.cameraState
        ? { position: command.cameraState.position, target: command.cameraState.target }
        : current.camera_state,
      version: nextVersion,
      updated_at: nowIso,
    };

    const updateAudit = this.buildOperationalLog(
      id,
      actorId,
      'UPDATED',
      command.expectedVersion,
      nextVersion,
    );

    const committed = await this.repo.updateIfVersion(
      id,
      command.expectedVersion,
      updatedRow,
      updateAudit,
    );

    if (!committed) {
      const latest = (await this.repo.findById(id)) ?? current;
      const raceConflictAudit = this.buildOperationalLog(
        id,
        actorId,
        'CONCURRENCY_CONFLICT',
        command.expectedVersion,
        latest.version,
      );
      await this.repo.appendAuditLog(raceConflictAudit);
      return {
        status: 'CONCURRENCY_CONFLICT',
        currentVersion: latest.version,
        serverSnapshot: this.toDomainSnapshot(latest),
      };
    }

    const snapshot = this.toDomainSnapshot(updatedRow);
    // 4. Emit Realtime Event ONLY AFTER transaction committed
    this.realtime.publishToModelRoom(current.model_id, {
      type: 'annotation:updated',
      eventId: updateAudit.eventId,
      modelId: current.model_id,
      emittedAt: nowIso,
      previousVersion: command.expectedVersion,
      annotation: snapshot,
    });

    return {
      status: 'OK',
      snapshot,
    };
  }

  public async deleteAnnotation(
    id: string,
    actorId: string,
    actorRole: UserRole = 'REVIEWER',
  ): Promise<DeleteAnnotationOutcome> {
    const current = await this.repo.findById(id);
    if (!current) {
      return { status: 'NOT_FOUND' };
    }

    const canDelete = canActorModifyAnnotation(
      { id: actorId, role: actorRole },
      { authorId: current.author_id },
      'DELETE',
    );
    if (!canDelete) {
      return {
        status: 'FORBIDDEN',
        message: 'Only the annotation author or a PROJECT_LEAD can delete an annotation.',
      };
    }

    const nowIso = this.clock.now().toISOString();
    const deleteAudit = this.buildOperationalLog(
      id,
      actorId,
      'DELETED',
      current.version,
      current.version + 1,
    );
    const deleted = await this.repo.deleteById(id, deleteAudit);
    if (!deleted) {
      return { status: 'NOT_FOUND' };
    }

    this.realtime.publishToModelRoom(current.model_id, {
      type: 'annotation:deleted',
      eventId: deleteAudit.eventId,
      modelId: current.model_id,
      emittedAt: nowIso,
      annotationId: id,
    });

    return { status: 'OK', deletedId: id };
  }

  public async exportModelAnnotations(
    modelId: string,
  ): Promise<{ status: 'OK'; data: ExportFileV1 } | { status: 'MODEL_NOT_FOUND' }> {
    const model = await this.repo.findModelById(modelId);
    if (!model) {
      return { status: 'MODEL_NOT_FOUND' };
    }

    const allRows: InternalDbAnnotationRecord[] = [];
    let cursor: string | undefined = undefined;
    while (true) {
      const page = await this.repo.listByModel(modelId, {
        cursor,
        limit: EXPORT_PAGE_SIZE,
      });
      allRows.push(...page.rows);
      if (!page.nextCursor) {
        break;
      }
      cursor = page.nextCursor;
    }

    return {
      status: 'OK',
      data: {
        schemaVersion: '1.0',
        exportedAt: this.clock.now().toISOString(),
        modelMeta: {
          name: model.name,
          fileHash: model.fileHash,
        },
        annotations: allRows.map((r) => this.toDomainSnapshot(r)),
      },
    };
  }

  /**
   * Computes complete room-join catch-up state (missed updates + offline deletions) using the
   * unbounded `listVersionIndex` query so models with >1,000 pins never truncate or emit false deletions.
   */
  public async getRoomJoinSync(
    modelId: string,
    knownVersions?: Record<string, number>,
  ): Promise<RoomJoinSyncOutcome> {
    const model = await this.repo.findModelById(modelId);
    if (!model) {
      return { status: 'MODEL_NOT_FOUND' };
    }

    if (!knownVersions) {
      return { status: 'OK', deletedAnnotationIds: [] };
    }

    const versionIndex = await this.repo.listVersionIndex(modelId);
    const serverIds = new Set<string>();
    const missedIds: string[] = [];

    for (const entry of versionIndex) {
      serverIds.add(entry.id);
      const rawClientVersion = knownVersions[entry.id];
      const clientKnownVersion =
        typeof rawClientVersion === 'number' && Number.isFinite(rawClientVersion)
          ? rawClientVersion
          : 0;
      if (entry.version > clientKnownVersion) {
        missedIds.push(entry.id);
      }
    }

    const deletedSet = new Set<string>();
    for (const knownId of Object.keys(knownVersions)) {
      if (knownId && !serverIds.has(knownId)) {
        deletedSet.add(knownId);
      }
    }

    const missedAnnotations: AnnotationDomainSnapshot[] = [];
    // A pin can be deleted after `listVersionIndex` but before its snapshot is fetched. Report it as
    // deleted when the client knows it, otherwise the client would keep a stale pin.
    const collectMissed = (missedId: string, record: InternalDbAnnotationRecord | undefined) => {
      if (record && record.model_id === modelId) {
        missedAnnotations.push(this.toDomainSnapshot(record));
      } else if (Object.prototype.hasOwnProperty.call(knownVersions, missedId)) {
        deletedSet.add(missedId);
      }
    };
    if (missedIds.length > 0) {
      if (typeof this.repo.findByIds === 'function') {
        const fetched = await this.repo.findByIds(missedIds);
        const byId = new Map(fetched.map((record) => [record.id, record] as const));
        for (const missedId of missedIds) {
          collectMissed(missedId, byId.get(missedId));
        }
      } else {
        for (const missedId of missedIds) {
          collectMissed(missedId, await this.repo.findById(missedId));
        }
      }
    }

    return {
      status: 'OK',
      missedAnnotations,
      deletedAnnotationIds: [...deletedSet],
    };
  }

  /**
   * Returns the rows as the database stored them (author names come from `users`, UUIDs are lowercased)
   * so the response and realtime events match a later GET. A row that already moved past the imported
   * version keeps its planned snapshot, which still matches the version this import committed.
   */
  private async readBackImported(
    planned: AnnotationDomainSnapshot[],
  ): Promise<AnnotationDomainSnapshot[]> {
    if (typeof this.repo.findByIds !== 'function') {
      return planned;
    }
    let stored: InternalDbAnnotationRecord[];
    try {
      stored = await this.repo.findByIds(planned.map((p) => p.id));
    } catch (error) {
      // The import is already committed: failing now would make the client retry a successful write.
      console.error('Import committed but reading it back failed:', error);
      return planned;
    }
    const byId = new Map(stored.map((r) => [r.id.toLowerCase(), r] as const));
    return planned.map((p) => {
      const row = byId.get(p.id.toLowerCase());
      return row && row.version === p.version ? this.toDomainSnapshot(row) : p;
    });
  }

  public async importModelAnnotations(
    modelId: string,
    actorId: string,
    dto: ImportAnnotationsRequestDto,
    actorRole: UserRole = 'REVIEWER',
    actorName?: string,
  ): Promise<ImportAnnotationsOutcome> {
    const model = await this.repo.findModelById(modelId);
    if (!model) {
      return { status: 'MODEL_NOT_FOUND' };
    }

    if (
      !dto ||
      typeof dto !== 'object' ||
      !dto.payload ||
      typeof dto.payload !== 'object' ||
      Array.isArray(dto.payload)
    ) {
      const schemaCheck = validateExportPayload(dto?.payload);
      return {
        status: 'VALIDATION_FAILED',
        itemErrors: schemaCheck.valid
          ? [
              {
                index: -1,
                annotationId: '',
                reasonCode: 'INVALID_SCHEMA',
                message: 'Import payload must be a JSON object matching ExportFileV1.',
              },
            ]
          : schemaCheck.itemErrors,
      };
    }

    const mode = dto.mode ?? 'STRICT';
    const cloneAsNew = mode === 'CLONE_AS_NEW';
    if (mode === 'STRICT') {
      const actualHash =
        typeof dto.payload.modelMeta?.fileHash === 'string'
          ? dto.payload.modelMeta.fileHash
          : '';
      if (actualHash.length === 0 || actualHash !== model.fileHash) {
        return {
          status: 'HASH_MISMATCH',
          expectedFileHash: model.fileHash,
          actualFileHash: actualHash,
        };
      }
    }

    const validation = validateExportPayload(dto.payload);
    if (!validation.valid) {
      return {
        status: 'VALIDATION_FAILED',
        itemErrors: validation.itemErrors,
      };
    }

    const existingById = new Map<string, InternalDbAnnotationRecord>();
    const importItemErrors: ImportItemError[] = [];
    const seenIds = new Set<string>();
    let forbiddenMessage: string | null = null;

    for (const [index, item] of dto.payload.annotations.entries()) {
      if (seenIds.has(item.id)) {
        importItemErrors.push({
          index,
          annotationId: item.id,
          reasonCode: 'DUPLICATE_ANNOTATION_ID',
          message: `Annotation id "${item.id}" appears more than once in the import file.`,
        });
        continue;
      }
      seenIds.add(item.id);
      if (!isValidMeshName(item.meshName)) {
        importItemErrors.push({
          index,
          annotationId: item.id,
          reasonCode: 'INVALID_SCHEMA',
          message: `meshName must be a string of at most ${MAX_MESH_NAME_LENGTH} characters.`,
        });
        continue;
      }
      // Clones get fresh ids, so whatever is stored under the file's ids is neither read nor modified.
      if (cloneAsNew) continue;
      const existing = await this.repo.findById(item.id);
      if (!existing) continue;
      if (existing.model_id !== modelId) {
        importItemErrors.push({
          index,
          annotationId: item.id,
          reasonCode: 'ANNOTATION_ID_OWNED_BY_OTHER_MODEL',
          message: `Annotation id "${item.id}" already belongs to another model and cannot be imported here.`,
        });
        continue;
      }
      if (existing.status === 'ARCHIVED') {
        importItemErrors.push({
          index,
          annotationId: item.id,
          reasonCode: 'ANNOTATION_ARCHIVED_IMMUTABLE',
          message: `Annotation "${item.id}" is ARCHIVED and cannot be overwritten via import.`,
        });
        continue;
      }
      if (actorRole !== 'PROJECT_LEAD' && existing.author_id !== actorId) {
        forbiddenMessage = `Only the original author or a PROJECT_LEAD can overwrite existing annotation "${item.id}" via import.`;
      } else if (
        // A pin that stays locked (RESOLVED, or RESOLVED -> ARCHIVED) must not move through import either.
        existing.status === 'RESOLVED' &&
        (item.status === 'RESOLVED' || item.status === 'ARCHIVED') &&
        !(
          isSameVec3(existing.position, item.position) && isSameVec3(existing.normal, item.normal)
        )
      ) {
        importItemErrors.push({
          index,
          annotationId: item.id,
          reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED',
          message: `Annotation "${item.id}" is RESOLVED; import cannot change its position or normal.`,
        });
        continue;
      }
      existingById.set(item.id, existing);
    }

    if (importItemErrors.length > 0) {
      return { status: 'VALIDATION_FAILED', itemErrors: importItemErrors };
    }
    if (forbiddenMessage) {
      return { status: 'FORBIDDEN', message: forbiddenMessage };
    }

    const nowIso = this.clock.now().toISOString();
    const records: InternalDbAnnotationRecord[] = [];
    const audits: OperationalAuditLogEntry[] = [];

    for (const item of dto.payload.annotations) {
      const existing = existingById.get(item.id);
      const annotationId = cloneAsNew ? randomUUID() : item.id;
      // Import is a write: an existing row must move forward (stored + 1) so clients holding the
      // old version get 409 and realtime guards don't drop the change as stale. New rows keep the
      // exported version, except clones: they are brand-new annotations and start at 1.
      const version = existing
        ? existing.version + 1
        : !cloneAsNew && Number.isInteger(item.version) && item.version >= 1
          ? item.version
          : 1;

      const resolvedAuthorId = existing
        ? existing.author_id
        : actorRole === 'PROJECT_LEAD'
          ? item.authorId
          : actorId;
      const resolvedAuthorName = existing
        ? (existing.author_name ?? item.authorName)
        : actorRole === 'PROJECT_LEAD'
          ? item.authorName
          : (actorName ?? undefined);

      // The repository replaces the whole thread with this list: a stored comment missing here is deleted.
      const fromFile = (
        c: CommentSummary,
        author: { id: string; name?: string },
      ): CommentSummary => ({
        id: cloneAsNew ? randomUUID() : c.id,
        annotationId,
        authorId: author.id,
        ...(author.name ? { authorName: author.name } : {}),
        content: c.content,
        createdAt: toCanonicalTimestamp(c.createdAt),
      });
      let resolvedComments: CommentSummary[];
      if (actorRole === 'PROJECT_LEAD') {
        resolvedComments = item.comments.map((c) =>
          fromFile(c, { id: c.authorId, name: c.authorName }),
        );
      } else {
        // Case-insensitive like the PostgreSQL UUID key: otherwise re-casing a stored id would skip the
        // restore below and let a REVIEWER overwrite that comment through the persistence upsert.
        const existingCommentsById = new Map(
          (existing?.comments ?? []).map((c) => [c.id.toLowerCase(), c] as const),
        );
        resolvedComments = item.comments.map((c) => {
          const stored = existingCommentsById.get(c.id.toLowerCase());
          return stored ? { ...stored } : fromFile(c, { id: actorId, name: actorName });
        });
        // A REVIEWER may drop their own comments, never somebody else's: keep those the file left out.
        const fileCommentIds = new Set(item.comments.map((c) => c.id.toLowerCase()));
        for (const stored of existing?.comments ?? []) {
          if (stored.authorId !== actorId && !fileCommentIds.has(stored.id.toLowerCase())) {
            resolvedComments.push({ ...stored });
          }
        }
      }
      resolvedComments.sort(compareComments);

      records.push({
        id: annotationId,
        model_id: modelId,
        author_id: resolvedAuthorId,
        ...(resolvedAuthorName ? { author_name: resolvedAuthorName } : {}),
        status: item.status,
        version,
        position: [...item.position] as Vec3,
        normal: [...item.normal] as Vec3,
        camera_state: {
          position: [...item.cameraState.position] as Vec3,
          target: [...item.cameraState.target] as Vec3,
        },
        mesh_name: item.meshName ?? undefined,
        comments: resolvedComments,
        // Like the PostgreSQL upsert, never rewrite the creation time of an existing row.
        created_at: existing
          ? (existing.created_at ?? existing.updated_at)
          : item.createdAt && !cloneAsNew
            ? toCanonicalTimestamp(item.createdAt)
            : nowIso,
        updated_at: nowIso,
      });
      audits.push(
        existing
          ? this.buildOperationalLog(annotationId, actorId, 'UPDATED', existing.version, version)
          : this.buildOperationalLog(annotationId, actorId, 'CREATED', 0, version),
      );
    }

    // Restoring stored comments can drop the text that satisfied the first validation, so the final
    // records must pass the shared rules again before anything in the batch is written.
    const plannedSnapshots = records.map((r) => this.toDomainSnapshot(r));
    const finalValidation = validateExportPayload({
      ...dto.payload,
      annotations: plannedSnapshots,
    });
    if (!finalValidation.valid) {
      return {
        status: 'VALIDATION_FAILED',
        itemErrors: finalValidation.itemErrors,
      };
    }

    try {
      await this.repo.bulkReplaceOrInsert(modelId, records, audits);
    } catch (error) {
      if (error instanceof ImportVersionGuardError) {
        return {
          status: 'CONCURRENCY_CONFLICT',
          message:
            'Import aborted because one or more annotations were modified concurrently. Reload and retry.',
        };
      }
      if (error instanceof ImportPersistenceValidationError) {
        return {
          status: 'VALIDATION_FAILED',
          // A clone's generated id means nothing to the client: report the id from the file instead.
          itemErrors: cloneAsNew
            ? error.itemErrors.map((e) => ({
                ...e,
                annotationId: dto.payload.annotations[e.index]?.id ?? e.annotationId,
              }))
            : error.itemErrors,
        };
      }
      throw error;
    }

    const snapshots = await this.readBackImported(plannedSnapshots);

    // Broadcast realtime updates ONLY AFTER bulkReplaceOrInsert commits so peers stay in sync.
    for (let i = 0; i < snapshots.length; i++) {
      const snapshot = snapshots[i]!;
      const audit = audits[i]!;
      const existing = existingById.get(plannedSnapshots[i]!.id);
      if (existing) {
        this.realtime.publishToModelRoom(modelId, {
          type: 'annotation:updated',
          eventId: audit.eventId,
          modelId,
          emittedAt: nowIso,
          previousVersion: existing.version,
          annotation: snapshot,
        });
      } else {
        this.realtime.publishToModelRoom(modelId, {
          type: 'annotation:created',
          eventId: audit.eventId,
          modelId,
          emittedAt: nowIso,
          annotation: snapshot,
        });
      }
    }

    return {
      status: 'OK',
      importedCount: snapshots.length,
      annotations: snapshots,
    };
  }
}
