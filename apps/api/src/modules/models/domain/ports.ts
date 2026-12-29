import { type ModelRevisionScope, type ModelUploadStatus } from '@spriter/shared';

export interface InternalDbModelRecord {
  id: string;
  name: string;
  storage_key: string;
  file_size: number;
  file_hash: string;
  status: ModelUploadStatus;
  uploaded_by: string;
  created_at: string;
}

export interface UploadedObjectVerificationResult {
  exists: boolean;
  contentLength?: number;
  magicHex?: string;
}

export interface ObjectStoragePresignerPort {
  createPresignedPutUrl(params: {
    storageKey: string;
    fileSize: number;
    fileHash: string;
    expiresInSeconds: number;
  }): Promise<string>;

  createPresignedGetUrl(params: {
    storageKey: string;
    expiresInSeconds: number;
  }): Promise<string>;

  verifyUploadedObject?(storageKey: string): Promise<UploadedObjectVerificationResult>;
}

export interface ModelRepositoryPort {
  findById(id: string): Promise<InternalDbModelRecord | undefined>;
  listAll(): Promise<InternalDbModelRecord[]>;
  save(record: InternalDbModelRecord): Promise<void>;
}

export interface InternalDbModelRevisionRecord {
  id: string;
  model_id: string;
  source_model_id?: string;
  revision_number: number;
  scope: ModelRevisionScope;
  summary: string;
  author_id: string;
  author_name?: string;
  addressed_annotation_ids: string[];
  /** Paired with `addressed_annotation_ids` by index; absent when the mapping is unknown or incomplete. */
  source_annotation_ids?: string[];
  created_at: string;
}

/** Thrown by `save` when a linked annotation no longer exists at write time. */
export class RevisionAnnotationMissingError extends Error {
  constructor() {
    super('A linked annotation was deleted before the model revision could be saved.');
    this.name = 'RevisionAnnotationMissingError';
  }
}

export interface ModelRevisionRepositoryPort {
  /** Newest first. */
  listByModel(modelId: string): Promise<InternalDbModelRevisionRecord[]>;
  /** Highest `revision_number` across the given models, or 0 when they have no revisions. */
  getMaxRevisionNumber(modelIds: readonly string[]): Promise<number>;
  /** Atomically stores the revision together with its annotation links. */
  save(record: InternalDbModelRevisionRecord): Promise<void>;
}

/** The part of the annotations module that model revisions depend on. */
export interface AnnotationLookupPort {
  findById(id: string): Promise<{ id: string; model_id: string; status: string } | undefined>;
}
