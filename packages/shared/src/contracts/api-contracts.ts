import {
  type AnnotationDomainSnapshot,
  type AnnotationStatus,
  type CameraState,
  type CommentSummary,
  type PolicyReasonCode,
  type Vec3,
  evaluateAnnotationMutation,
  validateUnitNormal,
  validateVec3,
} from '../domain/annotation-policy.ts';

// ============================================================================
// 1. AUTH & PERMISSIONS CONTRACTS
// ============================================================================

export type UserRole = 'REVIEWER' | 'PROJECT_LEAD';

export interface UserSummary {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  role: UserRole;
}

export interface LoginRequestDto {
  email: string;
  password: string;
}

/**
 * Self-registration payload. Clients cannot choose a privileged role;
 * the server always assigns 'REVIEWER'. No admin role-elevation endpoint exists yet —
 * 'PROJECT_LEAD' accounts are currently provisioned via seed data or direct SQL update.
 */
export interface RegisterRequestDto {
  email: string;
  password: string;
  name: string;
  avatarUrl?: string;
}

export interface AuthSessionResponseDto {
  user: UserSummary;
  accessToken: string;
  expiresInSeconds: number;
}

/**
 * Permission Rules (Shared across UI & API):
 * - Any authenticated user (REVIEWER or PROJECT_LEAD) can create annotations, comment, and transition OPEN <-> IN_PROGRESS <-> RESOLVED.
 * - Only the annotation's original author OR a PROJECT_LEAD can transition RESOLVED -> ARCHIVED or delete an annotation.
 */
export function canActorModifyAnnotation(
  actor: Pick<UserSummary, 'id' | 'role'>,
  annotation: Pick<AnnotationDomainSnapshot, 'authorId'>,
  action: 'COMMENT' | 'TRANSITION_STANDARD' | 'ARCHIVE' | 'DELETE',
): boolean {
  if (action === 'COMMENT' || action === 'TRANSITION_STANDARD') {
    return Boolean(actor.id);
  }
  return actor.role === 'PROJECT_LEAD' || actor.id === annotation.authorId;
}

// ============================================================================
// 2. 3D MODEL METADATA & PRESIGNED UPLOAD CONTRACTS (STREAM A5 / B5 / C6)
// ============================================================================

/**
 * Maximum JSON payload size accepted directly by API Server (1MB).
 * Binary .glb files MUST be uploaded directly to S3/MinIO via Presigned URL.
 */
export const MAX_API_JSON_BODY_BYTES = 1_048_576;

export type ModelUploadStatus = 'UPLOAD_PENDING' | 'READY';

export interface ModelSummaryDto {
  id: string;
  name: string;
  storageKey: string;
  fileSize: number;
  fileHash: string;
  status: ModelUploadStatus;
  uploadedBy: string;
  downloadUrl?: string;
  createdAt: string;
}

/** `GET /api/v1/models`: READY models only, newest first, each with a fresh presigned `downloadUrl`. */
export interface ListModelsResponseDto {
  items: ModelSummaryDto[];
}

export interface RequestModelUploadUrlDto {
  fileName: string;
  fileSize: number;
  fileHash: string;
  contentType?: string;
}

export interface PresignedUploadResponseDto {
  modelId: string;
  uploadUrl: string;
  storageKey: string;
  expiresInSeconds: number;
  maxApiJsonBodyBytes: number;
}

export interface ConfirmModelUploadDto {
  fileSize: number;
  fileHash: string;
}

/** `GLOBAL`: concerns the whole model. `ANNOTATIONS`: addresses one or more specific pins. */
export type ModelRevisionScope = 'GLOBAL' | 'ANNOTATIONS';

/** Maximum length of a revision `summary` after trimming (minimum is 1). */
export const MAX_MODEL_REVISION_SUMMARY_LENGTH = 500;

export interface ModelRevisionSummaryDto {
  id: string;
  modelId: string;
  sourceModelId?: string;
  revisionNumber: number;
  scope: ModelRevisionScope;
  summary: string;
  authorId: string;
  authorName?: string;
  /** Annotation IDs on `modelId` addressed by this revision; empty when `scope === 'GLOBAL'`. */
  addressedAnnotationIds: string[];
  /**
   * Optional original annotation IDs (from `sourceModelId`) mapped to `addressedAnnotationIds` by index.
   * Omitted once any of those original annotations has been deleted, since the mapping is then incomplete.
   */
  sourceAnnotationIds?: string[];
  createdAt: string;
}

export interface CreateModelRevisionRequestDto {
  sourceModelId?: string;
  scope: ModelRevisionScope;
  /** Trimmed length must be 1..`MAX_MODEL_REVISION_SUMMARY_LENGTH`. */
  summary: string;
  /** Required and non-empty when `scope === 'ANNOTATIONS'`; ignored when `scope === 'GLOBAL'`. */
  addressedAnnotationIds?: string[];
  /** When present, must have the same length as `addressedAnnotationIds` (paired by index). */
  sourceAnnotationIds?: string[];
}

/** `GET /api/v1/models/:modelId/revisions`: newest first. */
export interface ListModelRevisionsResponseDto {
  items: ModelRevisionSummaryDto[];
}

/**
 * Revisions to show on one annotation: every `GLOBAL` revision of its model plus the `ANNOTATIONS`
 * revisions that address it. ARCHIVED annotations are immutable and never show revision events.
 */
export function filterRevisionsForAnnotation(
  revisions: ReadonlyArray<ModelRevisionSummaryDto>,
  annotation: Pick<AnnotationDomainSnapshot, 'id' | 'modelId' | 'status'>,
): ModelRevisionSummaryDto[] {
  if (annotation.status === 'ARCHIVED') {
    return [];
  }
  return revisions.filter(
    (rev) =>
      rev.modelId === annotation.modelId &&
      (rev.scope === 'GLOBAL' || rev.addressedAnnotationIds.includes(annotation.id)),
  );
}

// ============================================================================
// 3. REST API REQUEST / RESPONSE CONTRACTS (CRUD & PAGINATION)
// ============================================================================

export interface ListAnnotationsQueryDto {
  status?: AnnotationStatus;
  cursor?: string;
  limit?: number; // default 50, max 200
  updatedAfter?: string; // ISO timestamp for reconnect catch-up sync
}

export interface PaginatedAnnotationsResponseDto {
  items: AnnotationDomainSnapshot[];
  nextCursor: string | null;
  totalCount: number;
  serverTime: string;
}

export interface CreateAnnotationRequestDto {
  position: Vec3;
  normal: Vec3;
  cameraState: CameraState;
  meshName?: string;
  initialComment: string;
}

export interface CreateCommentRequestDto {
  content: string;
}

export interface CreateCommentResponseDto {
  comment: CommentSummary;
  annotationVersion: number;
}

export interface PatchAnnotationRequestDto {
  expectedVersion: number;
  status?: AnnotationStatus;
  position?: Vec3;
  normal?: Vec3;
  cameraState?: CameraState;
}

// ============================================================================
// 3. UNIFIED ERROR ENVELOPE (400 / 401 / 403 / 404 / 409 / 422)
// ============================================================================

export type ApiErrorCode =
  | PolicyReasonCode
  | 'MISSING_EXPECTED_VERSION'
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_OPERATION'
  | 'EMAIL_ALREADY_EXISTS'
  | 'PAYLOAD_TOO_LARGE'
  | 'NOT_FOUND'
  | 'ANNOTATION_NOT_FOUND'
  | 'MODEL_NOT_FOUND'
  | 'MODEL_UPLOAD_NOT_READY'
  | 'CONCURRENCY_CONFLICT'
  | 'IMPORT_MODEL_HASH_MISMATCH'
  | 'IMPORT_VALIDATION_FAILED'
  | 'INTERNAL_SERVER_ERROR';

export interface ImportItemError {
  index: number;
  annotationId: string;
  reasonCode:
    | PolicyReasonCode
    | 'INVALID_SCHEMA'
    | 'ANNOTATION_ID_OWNED_BY_OTHER_MODEL'
    | 'DUPLICATE_ANNOTATION_ID'
    | 'INVALID_UUID'
    | 'UNKNOWN_AUTHOR_ID'
    | 'DUPLICATE_COMMENT_ID'
    | 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION';
  message: string;
}

export interface ApiErrorEnvelope {
  errorCode: ApiErrorCode;
  message: string;
  /** Present on 409 CONCURRENCY_CONFLICT */
  currentVersion?: number;
  /** Present on 409 CONCURRENCY_CONFLICT so client can inspect or retry on latest state */
  serverSnapshot?: AnnotationDomainSnapshot;
  /** Present on 409 IMPORT_MODEL_HASH_MISMATCH */
  expectedFileHash?: string;
  actualFileHash?: string;
  /** Present on 422 IMPORT_VALIDATION_FAILED (per-annotation validation report) */
  itemErrors?: ImportItemError[];
}

// ============================================================================
// 4. EXPORT / IMPORT JSON v1 CONTRACT (UNIFIED FIELDS + LEGACY SPATIAL SUPPORT)
// ============================================================================

export interface ExportFileV1 {
  schemaVersion: '1.0';
  exportedAt: string;
  modelMeta: {
    name: string;
    fileHash: string;
  };
  annotations: AnnotationDomainSnapshot[];
}

export interface ImportAnnotationsRequestDto {
  /**
   * STRICT (default): Rejects with 409 IMPORT_MODEL_HASH_MISMATCH if payload.modelMeta.fileHash !== model.fileHash.
   * FORCE_HASH_MISMATCH: Proceeds even if fileHash differs (after user confirms warning dialog).
   * CLONE_AS_NEW: Carries annotations of a previous model revision over onto this model. Skips the fileHash
   * check and imports every annotation and comment as a fresh copy with a new UUID (annotations restart at
   * version = 1), so it never triggers ANNOTATION_ID_OWNED_BY_OTHER_MODEL and never modifies the source model.
   * Not idempotent: importing the same file twice creates two sets of copies.
   */
  mode?: 'STRICT' | 'FORCE_HASH_MISMATCH' | 'CLONE_AS_NEW';
  payload: ExportFileV1;
}

export interface ImportAnnotationsResponseDto {
  importedCount: number;
  annotations: AnnotationDomainSnapshot[];
}

// ============================================================================
// 5. OPERATIONAL TELEMETRY & ADR-001 CONFLICT MONITOR CONTRACTS ([A9 / A10])
// ============================================================================

export const ADR_001_CONFLICT_RATE_THRESHOLD = 0.08;

export interface OperationalTelemetryDto {
  windowDays: number;
  totalAuditEvents: number;
  totalPatchAttempts: number;
  updatedCount: number;
  conflictCount: number;
  invariantViolationCount: number;
  /** Ratio in [0, 1]: conflictCount / totalPatchAttempts */
  conflictRate: number;
  /** Percentage in [0, 100] rounded to 2 decimal places */
  conflictRatePercent: number;
  adr001Threshold: number;
  /** True when conflictRate > 0.08 (8%), triggering ADR-001 architecture review */
  adr001ReviewTriggered: boolean;
  generatedAt: string;
}

const VALID_ANNOTATION_STATUSES = new Set<string>(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'ARCHIVED']);

const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Checks for an ISO-8601 date/time string. `Date.parse` alone is not enough: engines also accept
 * free text such as "foo 1", which PostgreSQL then rejects.
 */
export function isValidIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' && ISO_TIMESTAMP_REGEX.test(value) && !Number.isNaN(Date.parse(value))
  );
}

/**
 * Validates an untrusted ExportFileV1 payload and returns per-item errors if any annotation violates
 * schema or domain invariants (e.g. RESOLVED/ARCHIVED without >=10 char comment, non-unit normal vector).
 * Never throws on malformed/null/primitive input.
 */
export function validateExportPayload(
  payload: unknown,
): { valid: true } | { valid: false; itemErrors: ImportItemError[] } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      valid: false,
      itemErrors: [
        {
          index: -1,
          annotationId: '',
          reasonCode: 'INVALID_SCHEMA',
          message: 'Import payload must be a JSON object matching ExportFileV1.',
        },
      ],
    };
  }

  const candidate = payload as Record<string, unknown>;
  if (candidate.schemaVersion !== '1.0') {
    return {
      valid: false,
      itemErrors: [
        {
          index: -1,
          annotationId: '',
          reasonCode: 'INVALID_SCHEMA',
          message: 'ExportFileV1 schemaVersion must be "1.0".',
        },
      ],
    };
  }

  if (!Array.isArray(candidate.annotations)) {
    return {
      valid: false,
      itemErrors: [
        {
          index: -1,
          annotationId: '',
          reasonCode: 'INVALID_SCHEMA',
          message: 'ExportFileV1 annotations must be an array.',
        },
      ],
    };
  }

  const itemErrors: ImportItemError[] = [];

  for (let idx = 0; idx < candidate.annotations.length; idx++) {
    const rawItem = candidate.annotations[idx];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      itemErrors.push({
        index: idx,
        annotationId: `index-${idx}`,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Each annotation entry must be an object.',
      });
      continue;
    }

    const item = rawItem as Record<string, unknown>;
    const annotationId =
      typeof item.id === 'string' && item.id.trim().length > 0 ? item.id : `index-${idx}`;

    if (typeof item.id !== 'string' || item.id.trim().length === 0) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Annotation id must be a non-empty string.',
      });
      continue;
    }

    if (typeof item.authorId !== 'string' || item.authorId.trim().length === 0) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Annotation authorId must be a non-empty string.',
      });
      continue;
    }

    if (typeof item.status !== 'string' || !VALID_ANNOTATION_STATUSES.has(item.status)) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Annotation status must be one of OPEN, IN_PROGRESS, RESOLVED, or ARCHIVED.',
      });
      continue;
    }

    if (!validateVec3(item.position) || !validateVec3(item.normal)) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'position and normal must be finite [x, y, z] tuples.',
      });
      continue;
    }

    if (!validateUnitNormal(item.normal)) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_UNIT_NORMAL_VECTOR',
        message: 'Surface normal vector must be normalized (unit length ~ 1.0).',
      });
      continue;
    }

    const cameraState = item.cameraState;
    if (
      !cameraState ||
      typeof cameraState !== 'object' ||
      Array.isArray(cameraState) ||
      !validateVec3((cameraState as Record<string, unknown>).position) ||
      !validateVec3((cameraState as Record<string, unknown>).target)
    ) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'cameraState must contain finite [x, y, z] position and target tuples.',
      });
      continue;
    }

    if (
      (item.createdAt !== undefined && !isValidIsoTimestamp(item.createdAt)) ||
      (item.updatedAt !== undefined && !isValidIsoTimestamp(item.updatedAt))
    ) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Annotation createdAt and updatedAt must be valid ISO-8601 timestamps.',
      });
      continue;
    }

    const rawComments = item.comments;
    if (!Array.isArray(rawComments)) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message: 'Annotation comments must be an array.',
      });
      continue;
    }

    let commentsValid = true;
    const validatedComments: CommentSummary[] = [];
    for (const rawComment of rawComments) {
      if (!rawComment || typeof rawComment !== 'object' || Array.isArray(rawComment)) {
        commentsValid = false;
        break;
      }
      const c = rawComment as Record<string, unknown>;
      if (
        typeof c.id !== 'string' ||
        c.id.trim().length === 0 ||
        typeof c.authorId !== 'string' ||
        c.authorId.trim().length === 0 ||
        typeof c.content !== 'string' ||
        c.content.trim().length === 0 ||
        !isValidIsoTimestamp(c.createdAt)
      ) {
        commentsValid = false;
        break;
      }
      validatedComments.push({
        id: c.id,
        authorId: c.authorId,
        ...(typeof c.authorName === 'string' ? { authorName: c.authorName } : {}),
        ...(typeof c.annotationId === 'string' ? { annotationId: c.annotationId } : {}),
        content: c.content,
        createdAt: c.createdAt,
      });
    }
    if (!commentsValid) {
      itemErrors.push({
        index: idx,
        annotationId,
        reasonCode: 'INVALID_SCHEMA',
        message:
          'Each comment must be an object with non-empty string id, authorId and content, and an ISO-8601 createdAt.',
      });
      continue;
    }

    if (item.status === 'RESOLVED' || item.status === 'ARCHIVED') {
      // ARCHIVED is only reachable through RESOLVED, so both must satisfy the OPEN -> RESOLVED rule.
      const check = evaluateAnnotationMutation(
        {
          status: 'OPEN',
          comments: validatedComments,
          position: item.position,
          normal: item.normal,
        },
        { status: 'RESOLVED' },
      );
      if (!check.allowed && check.reasonCode) {
        itemErrors.push({
          index: idx,
          annotationId,
          reasonCode: check.reasonCode,
          message: check.message ?? `Invalid ${item.status} state in import payload.`,
        });
      }
    }
  }

  return itemErrors.length === 0 ? { valid: true } : { valid: false, itemErrors };
}
