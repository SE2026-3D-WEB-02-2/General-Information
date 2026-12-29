import { randomUUID } from 'node:crypto';
import {
  type ConfirmModelUploadDto,
  type ListModelsResponseDto,
  MAX_API_JSON_BODY_BYTES,
  type ModelSummaryDto,
  type PresignedUploadResponseDto,
  type RequestModelUploadUrlDto,
  type UserRole,
} from '@spriter/shared';
import {
  type InternalDbModelRecord,
  type ModelRepositoryPort,
  type ObjectStoragePresignerPort,
} from './ports.ts';

export const PRESIGNED_URL_TTL_SECONDS = 900; // 15 minutes
export const MAX_MODEL_FILE_BYTES = 500 * 1024 * 1024; // 500 MiB
const MAX_FILE_NAME_LENGTH = 255; // models.name is VARCHAR(255)
const GLB_MAGIC_HEX = '676c5446'; // ASCII "glTF"
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

export class ModelService {
  private readonly repo: ModelRepositoryPort;
  private readonly storage: ObjectStoragePresignerPort;
  private readonly nowFn: () => Date;
  private readonly maxFileSizeBytes: number;

  constructor(
    repo: ModelRepositoryPort,
    storage: ObjectStoragePresignerPort,
    nowFn: () => Date = () => new Date(),
    options?: { maxFileSizeBytes?: number },
  ) {
    this.repo = repo;
    this.storage = storage;
    this.nowFn = nowFn;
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
}
