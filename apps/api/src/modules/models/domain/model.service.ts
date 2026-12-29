import { randomUUID } from 'node:crypto';
import {
  type ConfirmModelUploadDto,
  type CreateModelRevisionRequestDto,
  type ListModelRevisionsResponseDto,
  type ListModelsResponseDto,
  MAX_API_JSON_BODY_BYTES,
  MAX_MODEL_REVISION_SUMMARY_LENGTH,
  type ModelRevisionSummaryDto,
  type ModelSummaryDto,
  type PresignedUploadResponseDto,
  type RequestModelUploadUrlDto,
  type UserRole,
} from '@spriter/shared';
import {
  type AnnotationLookupPort,
  type InternalDbModelRecord,
  type InternalDbModelRevisionRecord,
  type ModelRepositoryPort,
  type ModelRevisionRepositoryPort,
  type ObjectStoragePresignerPort,
  RevisionAnnotationMissingError,
} from './ports.ts';

export const PRESIGNED_URL_TTL_SECONDS = 900; // 15 minutes
export const MAX_MODEL_FILE_BYTES = 500 * 1024 * 1024; // 500 MiB
const MAX_FILE_NAME_LENGTH = 255; // models.name is VARCHAR(255)
const GLB_MAGIC_HEX = '676c5446'; // ASCII "glTF"
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

export type CreateModelRevisionResult =
  | { status: 'OK'; revision: ModelRevisionSummaryDto }
  | { status: 'NOT_FOUND'; message: string }
  | { status: 'INVALID_INPUT'; message: string }
  | {
      status: 'UNPROCESSABLE';
      errorCode: 'VALIDATION_FAILED' | 'ANNOTATION_ARCHIVED_IMMUTABLE';
      message: string;
    };

function isNonEmptyStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((id) => typeof id === 'string' && id.trim().length > 0)
  );
}

function toRevisionSummary(record: InternalDbModelRevisionRecord): ModelRevisionSummaryDto {
  return {
    id: record.id,
    modelId: record.model_id,
    ...(record.source_model_id ? { sourceModelId: record.source_model_id } : {}),
    revisionNumber: record.revision_number,
    scope: record.scope,
    summary: record.summary,
    authorId: record.author_id,
    ...(record.author_name ? { authorName: record.author_name } : {}),
    addressedAnnotationIds: record.addressed_annotation_ids,
    ...(record.source_annotation_ids ? { sourceAnnotationIds: record.source_annotation_ids } : {}),
    createdAt: record.created_at,
  };
}

export class ModelService {
  private readonly repo: ModelRepositoryPort;
  private readonly storage: ObjectStoragePresignerPort;
  private readonly nowFn: () => Date;
  private readonly maxFileSizeBytes: number;
  private readonly revisionRepo?: ModelRevisionRepositoryPort;
  private readonly annotationLookup?: AnnotationLookupPort;

  constructor(
    repo: ModelRepositoryPort,
    storage: ObjectStoragePresignerPort,
    nowFn: () => Date = () => new Date(),
    options?: {
      maxFileSizeBytes?: number;
      revisionRepo?: ModelRevisionRepositoryPort;
      annotationLookup?: AnnotationLookupPort;
    },
  ) {
    this.repo = repo;
    this.storage = storage;
    this.nowFn = nowFn;
    this.revisionRepo = options?.revisionRepo;
    this.annotationLookup = options?.annotationLookup;
    const envCap = Number(process.env.MAX_MODEL_FILE_BYTES);
    this.maxFileSizeBytes =
      options?.maxFileSizeBytes ??
      (Number.isInteger(envCap) && envCap > 0 ? envCap : MAX_MODEL_FILE_BYTES);
  }

  private async toModelSummary(record: InternalDbModelRecord): Promise<ModelSummaryDto> {
    const downloadUrl =
      record.status === 'READY'
        ? await this.storage.createPresignedGetUrl({
            storageKey: record.storage_key,
            expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
          })
        : undefined;

    return {
      id: record.id,
      name: record.name,
      storageKey: record.storage_key,
      fileSize: record.file_size,
      fileHash: record.file_hash,
      status: record.status,
      uploadedBy: record.uploaded_by,
      ...(downloadUrl ? { downloadUrl } : {}),
      createdAt: record.created_at,
    };
  }

  public async requestPresignedUpload(
    actorId: string,
    dto: RequestModelUploadUrlDto,
  ): Promise<
    | { status: 'OK'; data: PresignedUploadResponseDto }
    | { status: 'INVALID_INPUT'; message: string }
  > {
    const fileName = typeof dto?.fileName === 'string' ? dto.fileName.trim() : '';
    if (!fileName || !/\.(glb|gltf)$/i.test(fileName)) {
      return {
        status: 'INVALID_INPUT',
        message: 'fileName must have a .glb or .gltf extension.',
      };
    }
    if (fileName.length > MAX_FILE_NAME_LENGTH) {
      return {
        status: 'INVALID_INPUT',
        message: `fileName must not exceed ${MAX_FILE_NAME_LENGTH} characters.`,
      };
    }
    const baseName = fileName.split(/[\\/]/).pop()!.replace(/\.(glb|gltf)$/i, '');
    if (baseName.trim().length === 0) {
      return {
        status: 'INVALID_INPUT',
        message: 'fileName must have a name before the .glb or .gltf extension.',
      };
    }
    if (
      !Number.isInteger(dto?.fileSize) ||
      dto.fileSize <= 0 ||
      dto.fileSize > this.maxFileSizeBytes
    ) {
      return {
        status: 'INVALID_INPUT',
        message: `fileSize must be a positive integer between 1 and ${this.maxFileSizeBytes} bytes.`,
      };
    }
    if (typeof dto?.fileHash !== 'string' || !SHA256_HEX_REGEX.test(dto.fileHash)) {
      return {
        status: 'INVALID_INPUT',
        message: 'fileHash must be a valid 64-character SHA-256 hex digest.',
      };
    }

    const modelId = randomUUID();
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `models/${modelId}/${safeName}`;
    const fileHashLower = dto.fileHash.toLowerCase();

    const record: InternalDbModelRecord = {
      id: modelId,
      name: fileName,
      storage_key: storageKey,
      file_size: dto.fileSize,
      file_hash: fileHashLower,
      status: 'UPLOAD_PENDING',
      uploaded_by: actorId,
      created_at: this.nowFn().toISOString(),
    };

    await this.repo.save(record);

    const uploadUrl = await this.storage.createPresignedPutUrl({
      storageKey,
      fileSize: dto.fileSize,
      fileHash: fileHashLower,
      expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
    });

    return {
      status: 'OK',
      data: {
        modelId,
        uploadUrl,
        storageKey,
        expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
        maxApiJsonBodyBytes: MAX_API_JSON_BODY_BYTES,
      },
    };
  }

  public async confirmModelUpload(
    modelId: string,
    dto: ConfirmModelUploadDto,
    actorId: string,
    actorRole: UserRole = 'REVIEWER',
  ): Promise<
    | { status: 'OK'; model: ModelSummaryDto }
    | { status: 'NOT_FOUND' }
    | { status: 'FORBIDDEN'; message: string }
    | { status: 'HASH_OR_SIZE_MISMATCH'; message: string }
    | {
        status: 'UPLOAD_NOT_VERIFIED';
        errorCode: 'MODEL_UPLOAD_NOT_READY' | 'VALIDATION_FAILED';
        message: string;
      }
  > {
    const existing = await this.repo.findById(modelId);
    if (!existing) {
      return { status: 'NOT_FOUND' };
    }

    if (existing.uploaded_by !== actorId && actorRole !== 'PROJECT_LEAD') {
      return {
        status: 'FORBIDDEN',
        message: 'Only the model uploader or a PROJECT_LEAD can confirm this model upload.',
      };
    }

    const normalizedHash = typeof dto?.fileHash === 'string' ? dto.fileHash.toLowerCase() : '';
    if (normalizedHash !== existing.file_hash || dto?.fileSize !== existing.file_size) {
      return {
        status: 'HASH_OR_SIZE_MISMATCH',
        message:
          'Confirmed fileHash or fileSize does not match the presigned upload reservation.',
      };
    }

    if (this.storage.verifyUploadedObject) {
      const verification = await this.storage.verifyUploadedObject(existing.storage_key);
      if (!verification.exists) {
        return {
          status: 'UPLOAD_NOT_VERIFIED',
          errorCode: 'MODEL_UPLOAD_NOT_READY',
          message: 'Uploaded 3D model object was not found in object storage.',
        };
      }
      if (
        verification.contentLength !== undefined &&
        verification.contentLength !== existing.file_size
      ) {
        return {
          status: 'UPLOAD_NOT_VERIFIED',
          errorCode: 'VALIDATION_FAILED',
          message: `Uploaded object size (${verification.contentLength} bytes) does not match reserved fileSize (${existing.file_size} bytes).`,
        };
      }
      if (
        existing.name.toLowerCase().endsWith('.glb') &&
        verification.magicHex !== undefined &&
        verification.magicHex.toLowerCase() !== GLB_MAGIC_HEX
      ) {
        return {
          status: 'UPLOAD_NOT_VERIFIED',
          errorCode: 'VALIDATION_FAILED',
          message:
            'Uploaded .glb file failed binary glTF magic header validation (expected 0x676c5446 "glTF").',
        };
      }
    }

    const updated: InternalDbModelRecord = {
      ...existing,
      status: 'READY',
    };
    await this.repo.save(updated);

    return {
      status: 'OK',
      model: await this.toModelSummary(updated),
    };
  }

  public async listModels(): Promise<ListModelsResponseDto> {
    const ready = (await this.repo.listAll())
      .filter((record) => record.status === 'READY')
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return { items: await Promise.all(ready.map((record) => this.toModelSummary(record))) };
  }

  public async getModelById(
    modelId: string,
  ): Promise<{ status: 'OK'; model: ModelSummaryDto } | { status: 'NOT_FOUND' }> {
    const record = await this.repo.findById(modelId);
    if (!record) {
      return { status: 'NOT_FOUND' };
    }
    return {
      status: 'OK',
      model: await this.toModelSummary(record),
    };
  }

  private requireRevisionPorts(): {
    revisionRepo: ModelRevisionRepositoryPort;
    annotationLookup: AnnotationLookupPort;
  } {
    if (!this.revisionRepo || !this.annotationLookup) {
      throw new Error('ModelService needs revisionRepo and annotationLookup to handle revisions.');
    }
    return { revisionRepo: this.revisionRepo, annotationLookup: this.annotationLookup };
  }

  public async listModelRevisions(
    modelId: string,
  ): Promise<{ status: 'OK'; data: ListModelRevisionsResponseDto } | { status: 'NOT_FOUND' }> {
    const { revisionRepo } = this.requireRevisionPorts();
    const model = await this.repo.findById(modelId);
    if (!model) {
      return { status: 'NOT_FOUND' };
    }
    const records = await revisionRepo.listByModel(model.id);
    return { status: 'OK', data: { items: records.map(toRevisionSummary) } };
  }

  public async createModelRevision(
    modelId: string,
    actorId: string,
    actorName: string | undefined,
    dto: CreateModelRevisionRequestDto,
  ): Promise<CreateModelRevisionResult> {
    const { revisionRepo } = this.requireRevisionPorts();
    const model = await this.repo.findById(modelId);
    if (!model) {
      return { status: 'NOT_FOUND', message: '3D model not found.' };
    }

    if (dto?.scope !== 'GLOBAL' && dto?.scope !== 'ANNOTATIONS') {
      return { status: 'INVALID_INPUT', message: 'scope must be GLOBAL or ANNOTATIONS.' };
    }
    const summary = typeof dto.summary === 'string' ? dto.summary.trim() : '';
    // PostgreSQL TEXT cannot store NUL characters.
    if (
      summary.length === 0 ||
      summary.length > MAX_MODEL_REVISION_SUMMARY_LENGTH ||
      summary.includes('\0')
    ) {
      return {
        status: 'INVALID_INPUT',
        message: `summary must contain 1 to ${MAX_MODEL_REVISION_SUMMARY_LENGTH} characters.`,
      };
    }

    let sourceModel: InternalDbModelRecord | undefined;
    if (dto.sourceModelId !== undefined) {
      if (typeof dto.sourceModelId !== 'string' || dto.sourceModelId.trim().length === 0) {
        return { status: 'INVALID_INPUT', message: 'sourceModelId must be a non-empty string.' };
      }
      sourceModel = await this.repo.findById(dto.sourceModelId);
      if (!sourceModel) {
        return { status: 'NOT_FOUND', message: 'Source 3D model not found.' };
      }
    }

    let addressedIds: string[] = [];
    let sourceIds: string[] | undefined;
    if (dto.scope === 'ANNOTATIONS') {
      const links = await this.resolveRevisionLinks(model.id, sourceModel?.id, dto);
      if (links.status !== 'OK') {
        return links;
      }
      ({ addressedIds, sourceIds } = links);
    }

    const revisionNumber = sourceModel
      ? // A model derived from another starts at Rev #2: its source is Rev #1 even without a record.
        Math.max(1, await revisionRepo.getMaxRevisionNumber([sourceModel.id, model.id])) + 1
      : (await revisionRepo.getMaxRevisionNumber([model.id])) + 1;

    const record: InternalDbModelRevisionRecord = {
      id: randomUUID(),
      model_id: model.id,
      ...(sourceModel ? { source_model_id: sourceModel.id } : {}),
      revision_number: revisionNumber,
      scope: dto.scope,
      summary,
      author_id: actorId,
      ...(actorName ? { author_name: actorName } : {}),
      addressed_annotation_ids: addressedIds,
      ...(sourceIds ? { source_annotation_ids: sourceIds } : {}),
      created_at: this.nowFn().toISOString(),
    };
    try {
      await revisionRepo.save(record);
    } catch (err) {
      if (err instanceof RevisionAnnotationMissingError) {
        return { status: 'UNPROCESSABLE', errorCode: 'VALIDATION_FAILED', message: err.message };
      }
      throw err;
    }
    return { status: 'OK', revision: toRevisionSummary(record) };
  }

  /** Validates and deduplicates the annotation links of an `ANNOTATIONS` revision. */
  private async resolveRevisionLinks(
    modelId: string,
    sourceModelId: string | undefined,
    dto: CreateModelRevisionRequestDto,
  ): Promise<
    | { status: 'OK'; addressedIds: string[]; sourceIds?: string[] }
    | Extract<CreateModelRevisionResult, { status: 'INVALID_INPUT' | 'UNPROCESSABLE' }>
  > {
    const { annotationLookup } = this.requireRevisionPorts();
    const { addressedAnnotationIds, sourceAnnotationIds } = dto;
    if (!isNonEmptyStringArray(addressedAnnotationIds)) {
      return {
        status: 'INVALID_INPUT',
        message: 'addressedAnnotationIds must be a non-empty array of ids when scope is ANNOTATIONS.',
      };
    }
    if (
      sourceAnnotationIds !== undefined &&
      (!isNonEmptyStringArray(sourceAnnotationIds) ||
        sourceAnnotationIds.length !== addressedAnnotationIds.length)
    ) {
      return {
        status: 'INVALID_INPUT',
        message: 'sourceAnnotationIds must contain one id per addressedAnnotationIds entry.',
      };
    }

    // Keyed by stored id, so differently-cased spellings of one UUID count as the same annotation.
    const links = new Map<string, string | undefined>();
    for (const [index, id] of addressedAnnotationIds.entries()) {
      const annotation = await annotationLookup.findById(id);
      if (!annotation || annotation.model_id !== modelId) {
        return {
          status: 'UNPROCESSABLE',
          errorCode: 'VALIDATION_FAILED',
          message: `Annotation "${id}" does not exist on this model.`,
        };
      }
      if (annotation.status === 'ARCHIVED') {
        return {
          status: 'UNPROCESSABLE',
          errorCode: 'ANNOTATION_ARCHIVED_IMMUTABLE',
          message: `Annotation "${id}" is ARCHIVED and cannot be addressed by a new revision.`,
        };
      }
      if (links.has(annotation.id)) continue;

      const sourceId = sourceAnnotationIds?.[index];
      if (sourceId === undefined) {
        links.set(annotation.id, undefined);
        continue;
      }
      const source = await annotationLookup.findById(sourceId);
      if (!source || (sourceModelId !== undefined && source.model_id !== sourceModelId)) {
        return {
          status: 'UNPROCESSABLE',
          errorCode: 'VALIDATION_FAILED',
          message: `Source annotation "${sourceId}" does not exist on the source model.`,
        };
      }
      links.set(annotation.id, source.id);
    }

    return {
      status: 'OK',
      addressedIds: [...links.keys()],
      ...(sourceAnnotationIds ? { sourceIds: [...links.values()] as string[] } : {}),
    };
  }
}
