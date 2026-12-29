import type {
  AnnotationDomainSnapshot,
  ApiErrorCode,
  ApiErrorEnvelope,
  AuthSessionResponseDto,
  ConfirmModelUploadDto,
  CreateAnnotationRequestDto,
  CreateCommentRequestDto,
  CreateModelRevisionRequestDto,
  ExportFileV1,
  ImportAnnotationsRequestDto,
  ImportAnnotationsResponseDto,
  ListAnnotationsQueryDto,
  ListModelRevisionsResponseDto,
  LoginRequestDto,
  ModelRevisionSummaryDto,
  ModelSummaryDto,
  PaginatedAnnotationsResponseDto,
  PatchAnnotationRequestDto,
  PresignedUploadResponseDto,
  RegisterRequestDto,
  RequestModelUploadUrlDto,
} from '@spriter/shared';
import type { WorkspaceApiPort } from '../features/annotations/workspace-ports.ts';

export class ApiClientError extends Error {
  readonly statusCode: number;
  readonly detail: ApiErrorEnvelope;
  constructor(statusCode: number, detail: ApiErrorEnvelope) {
    super(detail.message);
    this.name = 'ApiClientError';
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

const errorCodeByStatus: Partial<Record<number, ApiErrorCode>> = {
  401: 'UNAUTHORIZED', 403: 'FORBIDDEN_OPERATION', 404: 'NOT_FOUND', 413: 'PAYLOAD_TOO_LARGE',
};

function isErrorEnvelope(body: unknown): body is ApiErrorEnvelope {
  return typeof body === 'object' && body !== null &&
    'errorCode' in body && typeof body.errorCode === 'string' &&
    'message' in body && typeof body.message === 'string';
}

export class HttpAnnotationApi implements WorkspaceApiPort {
  onUnauthorized?: () => void;
  private token: string | null = null;
  private sessionRequests = new AbortController();
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    baseUrl = 'http://localhost:4000',
    fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
  }

  setAccessToken(token: string | null): void {
    if (token === this.token) return;
    this.sessionRequests.abort();
    this.sessionRequests = new AbortController();
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { signal } = this.sessionRequests;
    const headers = new Headers(init.headers);
    if (init.body !== undefined) headers.set('Content-Type', 'application/json');
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { ...init, headers, signal });
    signal.throwIfAborted();
    const text = await response.text();
    signal.throwIfAborted();
    let body: unknown;
    let isJson = true;
    // A proxy in front of the API answers 502/504 with an HTML page.
    try { body = JSON.parse(text); } catch { isJson = false; }
    if (response.ok && isJson) return body as T;

    const error = new ApiClientError(response.status, isErrorEnvelope(body) ? body : {
      errorCode: errorCodeByStatus[response.status] ?? 'INTERNAL_SERVER_ERROR',
      message: response.ok
        ? 'Máy chủ trả về dữ liệu không hợp lệ. Vui lòng thử lại.'
        : `Máy chủ không xử lý được yêu cầu (HTTP ${response.status}). Vui lòng thử lại.`,
    });
    // Without a token this is a failed sign-in, not an expired session.
    if (response.status === 401 && headers.has('Authorization')) this.onUnauthorized?.();
    throw error;
  }

  getModel(modelId: string): Promise<ModelSummaryDto> {
    return this.request('/api/v1/models/' + encodeURIComponent(modelId));
  }

  listModels(): Promise<{ items: ModelSummaryDto[] }> {
    return this.request('/api/v1/models', { cache: 'no-store' });
  }

  listModelRevisions(modelId: string): Promise<ListModelRevisionsResponseDto> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/revisions`, { cache: 'no-store' });
  }

  createModelRevision(modelId: string, body: CreateModelRevisionRequestDto): Promise<ModelRevisionSummaryDto> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/revisions`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  listAnnotations(modelId: string, query: ListAnnotationsQueryDto = {}): Promise<PaginatedAnnotationsResponseDto> {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.cursor) params.set('cursor', query.cursor);
    if (query.limit) params.set('limit', String(query.limit));
    if (query.updatedAfter) params.set('updatedAfter', query.updatedAfter);
    const suffix = params.size ? `?${params}` : '';
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/annotations${suffix}`, { cache: 'no-store' });
  }

  createAnnotation(modelId: string, body: CreateAnnotationRequestDto): Promise<AnnotationDomainSnapshot> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/annotations`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  addComment(annotationId: string, body: CreateCommentRequestDto): Promise<AnnotationDomainSnapshot> {
    return this.request(`/api/v1/annotations/${encodeURIComponent(annotationId)}/comments`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  async patchAnnotation(id: string, payload: PatchAnnotationRequestDto): Promise<
    | { ok: true; data: AnnotationDomainSnapshot }
    | { ok: false; statusCode: 409 | 422; errorCode: string; serverSnapshot?: AnnotationDomainSnapshot }
  > {
    try {
      const data = await this.request<AnnotationDomainSnapshot>(`/api/v1/annotations/${encodeURIComponent(id)}`, {
        method: 'PATCH', body: JSON.stringify(payload),
      });
      return { ok: true, data };
    } catch (error) {
      if (error instanceof ApiClientError && (error.statusCode === 409 || error.statusCode === 422)) {
        return {
          ok: false,
          statusCode: error.statusCode,
          errorCode: error.detail.errorCode,
          serverSnapshot: error.detail.serverSnapshot,
        };
      }
      throw error;
    }
  }

  deleteAnnotation(annotationId: string): Promise<{ deletedId: string }> {
    return this.request(`/api/v1/annotations/${encodeURIComponent(annotationId)}`, { method: 'DELETE' });
  }

  exportAnnotations(modelId: string): Promise<ExportFileV1> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/annotations/export`);
  }

  importAnnotations(modelId: string, body: ImportAnnotationsRequestDto): Promise<ImportAnnotationsResponseDto> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/annotations/import`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  login(body: LoginRequestDto): Promise<AuthSessionResponseDto> {
    return this.request('/api/v1/auth/login', { method: 'POST', body: JSON.stringify(body) });
  }

  register(body: RegisterRequestDto): Promise<AuthSessionResponseDto> {
    return this.request('/api/v1/auth/register', { method: 'POST', body: JSON.stringify(body) });
  }

  requestUploadUrl(body: RequestModelUploadUrlDto): Promise<PresignedUploadResponseDto> {
    return this.request('/api/v1/models/upload-url', { method: 'POST', body: JSON.stringify(body) });
  }

  confirmUpload(modelId: string, body: ConfirmModelUploadDto): Promise<ModelSummaryDto> {
    return this.request(`/api/v1/models/${encodeURIComponent(modelId)}/confirm`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }
}
