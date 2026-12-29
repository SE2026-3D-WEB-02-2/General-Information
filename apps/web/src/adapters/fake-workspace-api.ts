import {
  type AnnotationDomainSnapshot,
  type ApiErrorCode,
  type AuthSessionResponseDto,
  type ConfirmModelUploadDto,
  type CreateAnnotationRequestDto,
  type CreateCommentRequestDto,
  type CreateModelRevisionRequestDto,
  type ExportFileV1,
  type ImportAnnotationsRequestDto,
  type ImportAnnotationsResponseDto,
  type ImportItemError,
  type ListAnnotationsQueryDto,
  type ListModelRevisionsResponseDto,
  type LoginRequestDto,
  type ModelRevisionSummaryDto,
  type ModelSummaryDto,
  type PaginatedAnnotationsResponseDto,
  type PatchAnnotationRequestDto,
  type PresignedUploadResponseDto,
  type RegisterRequestDto,
  type RequestModelUploadUrlDto,
  type UserSummary,
  type Vec3,
  MAX_MODEL_REVISION_SUMMARY_LENGTH,
  canActorModifyAnnotation,
  evaluateAnnotationMutation,
  validateExportPayload,
  validateSurfacePick,
} from '@spriter/shared';
import type { WorkspaceApiPort } from '../features/annotations/workspace-ports.ts';
import { ApiClientError } from './http-annotation-api.ts';

const MODEL_ID = 'model-gltf-01';
const FILE_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// Pins sit on the surfaces of viewport/assets/demo-model.glb, in model-local space (see viewport/dev/make-demo-glb.mjs).
const seed: AnnotationDomainSnapshot[] = [
  {
    id: 'ann-demo-1', modelId: MODEL_ID, authorId: 'user-ui-hieu', authorName: 'Hồ Trọng Hiếu',
    status: 'OPEN', version: 1, position: [13.5, 2.2, -7.4], normal: [0, 0, 1],
    cameraState: { position: [14.8, 3.3, -2.6], target: [12.8, 1.8, -8.0] },
    meshName: 'Body_Tower',
    comments: [
      { id: 'c-demo-1', authorId: 'user-ui-hieu', authorName: 'Hồ Trọng Hiếu', content: 'Kiểm tra lại khoảng hở ở mép trước của cụm vỏ.', createdAt: '2026-10-24T08:15:00.000Z' },
      { id: 'c-demo-2', authorId: 'user-3d-huy', authorName: 'Hoàng Đức Huy', content: 'Mình sẽ đối chiếu vị trí này trên mô hình mới.', createdAt: '2026-10-24T09:10:00.000Z' },
    ],
    createdAt: '2026-10-24T08:15:00.000Z', updatedAt: '2026-10-24T09:10:00.000Z',
  },
  {
    id: 'ann-demo-2', modelId: MODEL_ID, authorId: 'user-3d-huy', authorName: 'Hoàng Đức Huy',
    status: 'IN_PROGRESS', version: 2, position: [13.5, 3.6, -8.0], normal: [0, 1, 0],
    cameraState: { position: [16.8, 5.6, -3.4], target: [13.2, 2.4, -8.0] },
    meshName: 'Roof_Wing',
    comments: [{ id: 'c-demo-3', authorId: 'user-3d-huy', authorName: 'Hoàng Đức Huy', content: 'Cần làm mềm đường bo ở cạnh dưới tay nắm.', createdAt: '2026-10-23T04:20:00.000Z' }],
    createdAt: '2026-10-23T04:20:00.000Z', updatedAt: '2026-10-24T07:10:00.000Z',
  },
  {
    id: 'ann-demo-3', modelId: MODEL_ID, authorId: 'user-lead-nekover2', authorName: 'Nekover2',
    status: 'RESOLVED', version: 3, position: [10.4, 0.4, -6.8], normal: [0, 1, 0],
    cameraState: { position: [9.8, 3.4, -2.4], target: [11.6, 1.1, -7.8] },
    meshName: 'Base_Plinth',
    comments: [{ id: 'c-demo-4', authorId: 'user-lead-nekover2', authorName: 'Nekover2', content: 'Đã chỉnh đường nối nắp theo bản CAD mới nhất.', createdAt: '2026-10-22T05:45:00.000Z' }],
    createdAt: '2026-10-21T10:00:00.000Z', updatedAt: '2026-10-22T05:45:00.000Z',
  },
];

function clientError(statusCode: number, errorCode: ApiErrorCode, message: string, extra: Record<string, unknown> = {}) {
  return new ApiClientError(statusCode, { errorCode, message, ...extra });
}

function sameVec3(a: Vec3, b: Vec3): boolean {
  return a.every((value, index) => value === b[index]);
}

/** Browser demo adapter. It deliberately keeps all data in memory. */
export class FakeWorkspaceApi implements WorkspaceApiPort {
  private readonly annotations = new Map(seed.map((item) => [item.id, structuredClone(item)]));
  private readonly pendingUploads = new Map<string, { name: string; storageKey: string }>();
  private user: UserSummary = { id: 'user-ui-hieu', email: 'hieu@spriter.local', name: 'Hồ Trọng Hiếu', role: 'REVIEWER' };
  private readonly initialModel: ModelSummaryDto = {
    id: MODEL_ID, name: 'turbine_housing_v1.glb', storageKey: 'demo/model.glb', fileSize: 14_520_832,
    fileHash: FILE_HASH, status: 'READY', uploadedBy: 'user-lead-nekover2', createdAt: '2026-10-24T00:00:00.000Z',
  };

  private readonly models = new Map<string, ModelSummaryDto>([[MODEL_ID, this.initialModel]]);

  /** Newest first. */
  private readonly revisions: ModelRevisionSummaryDto[] = [];

  private findModel(modelId: string): ModelSummaryDto {
    const model = this.models.get(modelId);
    if (!model) throw clientError(404, 'MODEL_NOT_FOUND', 'Không tìm thấy model.');
    return model;
  }

  setAccessToken(_token: string | null): void {}

  async getModel(modelId: string): Promise<ModelSummaryDto> {
    return { ...this.findModel(modelId) };
  }

  async listModels(): Promise<{ items: ModelSummaryDto[] }> {
    return { items: Array.from(this.models.values(), (model) => ({ ...model })) };
  }

  async listModelRevisions(modelId: string): Promise<ListModelRevisionsResponseDto> {
    this.findModel(modelId);
    return { items: structuredClone(this.revisions.filter((item) => item.modelId === modelId)) };
  }

  async createModelRevision(modelId: string, body: CreateModelRevisionRequestDto): Promise<ModelRevisionSummaryDto> {
    this.findModel(modelId);
    const { scope, sourceModelId } = body;
    if (scope !== 'GLOBAL' && scope !== 'ANNOTATIONS') throw clientError(400, 'VALIDATION_FAILED', 'Phạm vi cập nhật không hợp lệ.');
    const summary = body.summary.trim();
    if (summary.length === 0 || summary.length > MAX_MODEL_REVISION_SUMMARY_LENGTH) {
      throw clientError(400, 'VALIDATION_FAILED', `Ghi chú thay đổi cần từ 1 đến ${MAX_MODEL_REVISION_SUMMARY_LENGTH} ký tự.`);
    }
    if (sourceModelId !== undefined) this.findModel(sourceModelId);
    const links = scope === 'ANNOTATIONS' ? this.revisionLinks(modelId, body) : { addressedAnnotationIds: [] };

    const latestNumber = (modelIds: string[]) =>
      Math.max(0, ...this.revisions.filter((item) => modelIds.includes(item.modelId)).map((item) => item.revisionNumber));
    const created: ModelRevisionSummaryDto = {
      id: crypto.randomUUID(), modelId, ...(sourceModelId !== undefined ? { sourceModelId } : {}),
      // Like the server, a model derived from another starts at Rev #2.
      revisionNumber: sourceModelId === undefined ? latestNumber([modelId]) + 1 : Math.max(1, latestNumber([sourceModelId, modelId])) + 1,
      scope, summary, authorId: this.user.id, authorName: this.user.name, ...links, createdAt: new Date().toISOString(),
    };
    this.revisions.unshift(created);
    return structuredClone(created);
  }

  /** Checks the pins that a revision addresses. A pin listed twice counts once, and keeps its first source pin. */
  private revisionLinks(
    modelId: string, { sourceModelId, addressedAnnotationIds, sourceAnnotationIds }: CreateModelRevisionRequestDto,
  ): Pick<ModelRevisionSummaryDto, 'addressedAnnotationIds' | 'sourceAnnotationIds'> {
    if (!addressedAnnotationIds?.length) throw clientError(400, 'VALIDATION_FAILED', 'Cần chọn ít nhất một góp ý.');
    if (sourceAnnotationIds && sourceAnnotationIds.length !== addressedAnnotationIds.length) {
      throw clientError(400, 'VALIDATION_FAILED', 'Mỗi góp ý cần đúng một pin gốc.');
    }
    const sourceByAddressed = new Map<string, string | undefined>();
    for (const [index, id] of addressedAnnotationIds.entries()) {
      const pin = this.annotations.get(id);
      if (!pin || pin.modelId !== modelId) throw clientError(422, 'VALIDATION_FAILED', `Pin "${id}" không thuộc model này.`);
      if (pin.status === 'ARCHIVED') throw clientError(422, 'ANNOTATION_ARCHIVED_IMMUTABLE', `Pin "${id}" đã lưu trữ, không thể gắn bản cập nhật.`);
      if (sourceByAddressed.has(id)) continue;
      const sourceId = sourceAnnotationIds?.[index];
      if (sourceId !== undefined) {
        const source = this.annotations.get(sourceId);
        if (!source || (sourceModelId !== undefined && source.modelId !== sourceModelId)) {
          throw clientError(422, 'VALIDATION_FAILED', `Pin gốc "${sourceId}" không thuộc model nguồn.`);
        }
      }
      sourceByAddressed.set(id, sourceId);
    }
    return {
      addressedAnnotationIds: [...sourceByAddressed.keys()],
      ...(sourceAnnotationIds ? { sourceAnnotationIds: [...sourceByAddressed.values()] as string[] } : {}),
    };
  }

  async listAnnotations(modelId: string, query: ListAnnotationsQueryDto = {}): Promise<PaginatedAnnotationsResponseDto> {
    let items = Array.from(this.annotations.values()).filter((item) => item.modelId === modelId);
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.updatedAfter) {
      // Inclusive like the server: a change in the same millisecond as the last sync is not lost.
      const threshold = Date.parse(query.updatedAfter);
      items = items.filter((item) => Date.parse(item.updatedAt) >= threshold);
    }
    const totalCount = items.length;
    // Keyset cursor: it still works after the pin it names is deleted. Sort and filter must use the same order.
    items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const { cursor } = query;
    if (cursor) items = items.filter((item) => item.id > cursor);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const page = items.slice(0, limit);
    return {
      items: structuredClone(page), nextCursor: items.length > limit ? page.at(-1)?.id ?? null : null,
      totalCount, serverTime: new Date().toISOString(),
    };
  }

  async createAnnotation(modelId: string, body: CreateAnnotationRequestDto): Promise<AnnotationDomainSnapshot> {
    const check = validateSurfacePick(body);
    if (!check.valid || !body.initialComment.trim()) throw clientError(422, 'VALIDATION_FAILED', check.error ?? 'Cần nhập bình luận đầu tiên.');
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const annotation: AnnotationDomainSnapshot = {
      id, modelId, authorId: this.user.id, authorName: this.user.name, status: 'OPEN', version: 1,
      position: body.position, normal: body.normal, cameraState: body.cameraState, meshName: body.meshName,
      comments: [{ id: crypto.randomUUID(), authorId: this.user.id, authorName: this.user.name, content: body.initialComment.trim(), createdAt: now }],
      createdAt: now, updatedAt: now,
    };
    this.annotations.set(id, structuredClone(annotation));
    return annotation;
  }

  async addComment(id: string, body: CreateCommentRequestDto): Promise<AnnotationDomainSnapshot> {
    const current = this.annotations.get(id);
    if (!current) throw clientError(404, 'ANNOTATION_NOT_FOUND', 'Không tìm thấy pin.');
    if (current.status === 'ARCHIVED' || !body.content.trim()) throw clientError(422, 'VALIDATION_FAILED', 'Không thể thêm bình luận này.');
    const now = new Date().toISOString();
    const next: AnnotationDomainSnapshot = {
      ...current, version: current.version + 1, updatedAt: now,
      comments: [...current.comments, { id: crypto.randomUUID(), authorId: this.user.id, authorName: this.user.name, content: body.content.trim(), createdAt: now }],
    };
    this.annotations.set(id, structuredClone(next));
    return next;
  }

  async patchAnnotation(id: string, payload: PatchAnnotationRequestDto) {
    const current = this.annotations.get(id);
    if (!current) return { ok: false as const, statusCode: 422 as const, errorCode: 'ANNOTATION_NOT_FOUND' };
    if (current.version !== payload.expectedVersion) return { ok: false as const, statusCode: 409 as const, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: structuredClone(current) };
    const result = evaluateAnnotationMutation(current, payload);
    if (!result.allowed) return { ok: false as const, statusCode: 422 as const, errorCode: result.reasonCode ?? 'VALIDATION_FAILED' };
    const next: AnnotationDomainSnapshot = {
      ...current, status: payload.status ?? current.status, position: payload.position ?? current.position,
      normal: payload.normal ?? current.normal, cameraState: payload.cameraState ?? current.cameraState,
      version: current.version + 1, updatedAt: new Date().toISOString(),
    };
    this.annotations.set(id, structuredClone(next));
    return { ok: true as const, data: next };
  }

  async deleteAnnotation(annotationId: string): Promise<{ deletedId: string }> {
    const pin = this.annotations.get(annotationId);
    if (!pin) throw clientError(404, 'ANNOTATION_NOT_FOUND', 'Không tìm thấy pin.');
    if (!canActorModifyAnnotation(this.user, pin, 'DELETE')) {
      throw clientError(403, 'FORBIDDEN_OPERATION', 'Bạn không có quyền xóa pin này.');
    }
    this.annotations.delete(annotationId);
    return { deletedId: annotationId };
  }

  async exportAnnotations(modelId: string): Promise<ExportFileV1> {
    const { name, fileHash } = this.findModel(modelId);
    const annotations: AnnotationDomainSnapshot[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.listAnnotations(modelId, { cursor, limit: 200 });
      annotations.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return { schemaVersion: '1.0', exportedAt: new Date().toISOString(), modelMeta: { name, fileHash }, annotations };
  }

  async importAnnotations(modelId: string, body: ImportAnnotationsRequestDto): Promise<ImportAnnotationsResponseDto> {
    const model = this.findModel(modelId);
    const reject = (itemErrors: ImportItemError[]) =>
      clientError(422, 'IMPORT_VALIDATION_FAILED', 'Dữ liệu import không hợp lệ.', { itemErrors });
    const check = validateExportPayload(body.payload);
    if (!check.valid && check.itemErrors.some((item) => item.index < 0)) throw reject(check.itemErrors);
    // The payload comes from a user file: modelMeta may be missing whatever its type says.
    const actualFileHash = body.payload.modelMeta?.fileHash ?? '';
    if ((body.mode ?? 'STRICT') === 'STRICT' && actualFileHash !== model.fileHash) {
      throw clientError(409, 'IMPORT_MODEL_HASH_MISMATCH', 'Mã băm model không khớp.', { expectedFileHash: model.fileHash, actualFileHash });
    }
    if (!check.valid) throw reject(check.itemErrors);

    const cloneAsNew = body.mode === 'CLONE_AS_NEW';
    const itemErrors = this.importConflicts(modelId, body.payload.annotations, cloneAsNew);
    if (itemErrors.length > 0) throw reject(itemErrors);

    const updatedAt = new Date().toISOString();
    const annotations = body.payload.annotations.map((item): AnnotationDomainSnapshot => {
      if (cloneAsNew) {
        const id = crypto.randomUUID();
        return {
          ...structuredClone(item), id, modelId, version: 1, createdAt: updatedAt, updatedAt,
          // Like the server, the discussion keeps its own dates.
          comments: item.comments.map((comment) => ({ ...comment, id: crypto.randomUUID(), annotationId: id })),
        };
      }
      const current = this.annotations.get(item.id);
      return { ...structuredClone(item), modelId, version: current ? current.version + 1 : item.version, updatedAt };
    });
    for (const item of annotations) this.annotations.set(item.id, structuredClone(item));
    return { importedCount: annotations.length, annotations };
  }

  /** Reasons why the pins of a valid file cannot be written over the pins already stored. Clones overwrite nothing. */
  private importConflicts(modelId: string, items: readonly AnnotationDomainSnapshot[], cloneAsNew: boolean): ImportItemError[] {
    const errors: ImportItemError[] = [];
    const seen = new Set<string>();
    for (const [index, item] of items.entries()) {
      const fail = (reasonCode: ImportItemError['reasonCode'], message: string) =>
        errors.push({ index, annotationId: item.id, reasonCode, message });
      if (seen.has(item.id)) {
        fail('DUPLICATE_ANNOTATION_ID', `Pin "${item.id}" xuất hiện nhiều lần trong file.`);
        continue;
      }
      seen.add(item.id);
      if (cloneAsNew) continue;
      const current = this.annotations.get(item.id);
      if (!current) continue;
      if (current.modelId !== modelId) {
        fail('ANNOTATION_ID_OWNED_BY_OTHER_MODEL', `Pin "${item.id}" thuộc model khác.`);
        continue;
      }
      const { reasonCode } = evaluateAnnotationMutation(current, {
        // Like the server, an import may reopen a RESOLVED pin as OPEN and move it, just as it may with IN_PROGRESS.
        status: item.status === 'OPEN' ? 'IN_PROGRESS' : item.status,
        position: sameVec3(item.position, current.position) ? undefined : item.position,
        normal: sameVec3(item.normal, current.normal) ? undefined : item.normal,
      });
      // An import may restore any status, so a transition that is not allowed by hand is not an error here.
      if (reasonCode === 'ANNOTATION_ARCHIVED_IMMUTABLE') fail(reasonCode, `Pin "${item.id}" đã lưu trữ, không thể ghi đè.`);
      else if (reasonCode === 'SPATIAL_LOCKED_WHEN_RESOLVED') fail(reasonCode, `Pin "${item.id}" đã giải quyết, không thể đổi vị trí 3D.`);
    }
    return errors;
  }

  private session(): AuthSessionResponseDto {
    return { user: this.user, accessToken: 'demo-only-token', expiresInSeconds: 86_400 };
  }

  async login(body: LoginRequestDto): Promise<AuthSessionResponseDto> {
    if (!body.email.trim() || !body.password.trim()) throw clientError(422, 'VALIDATION_FAILED', 'Nhập email và mật khẩu.');
    this.user = { ...this.user, email: body.email.trim() };
    return this.session();
  }

  async register(body: RegisterRequestDto): Promise<AuthSessionResponseDto> {
    if (!body.email.trim() || body.password.length < 8 || !body.name.trim()) throw clientError(422, 'VALIDATION_FAILED', 'Kiểm tra lại tên, email và mật khẩu.');
    this.user = { id: crypto.randomUUID(), email: body.email.trim(), name: body.name.trim(), role: 'REVIEWER' };
    return this.session();
  }

  async requestUploadUrl(body: RequestModelUploadUrlDto): Promise<PresignedUploadResponseDto> {
    const modelId = crypto.randomUUID();
    const storageKey = 'demo/' + body.fileName;
    this.pendingUploads.set(modelId, { name: body.fileName, storageKey });
    return { modelId, uploadUrl: 'mock://spriter-upload', storageKey, expiresInSeconds: 900, maxApiJsonBodyBytes: 1_048_576 };
  }

  async confirmUpload(modelId: string, body: ConfirmModelUploadDto): Promise<ModelSummaryDto> {
    const upload = this.pendingUploads.get(modelId);
    if (!upload) return { ...this.findModel(modelId) };
    this.pendingUploads.delete(modelId);
    const model: ModelSummaryDto = {
      ...upload, id: modelId, fileSize: body.fileSize, fileHash: body.fileHash, status: 'READY',
      uploadedBy: this.user.id, createdAt: new Date().toISOString(),
    };
    this.models.set(modelId, model);
    return { ...model };
  }
}
