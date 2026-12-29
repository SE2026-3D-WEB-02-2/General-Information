import type {
  AnnotationDomainSnapshot,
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
  PresignedUploadResponseDto,
  RegisterRequestDto,
  RequestModelUploadUrlDto,
} from '@spriter/shared';
import type { AnnotationApiPort } from './AnnotationThreadController.ts';

export interface WorkspaceApiPort extends AnnotationApiPort {
  getModel?(modelId: string): Promise<ModelSummaryDto>;
  listModels?(): Promise<{ items: ModelSummaryDto[] }>;
  listModelRevisions?(modelId: string): Promise<ListModelRevisionsResponseDto>;
  createModelRevision?(modelId: string, body: CreateModelRevisionRequestDto): Promise<ModelRevisionSummaryDto>;
  listAnnotations(modelId: string, query?: ListAnnotationsQueryDto): Promise<PaginatedAnnotationsResponseDto>;
  createAnnotation(modelId: string, body: CreateAnnotationRequestDto): Promise<AnnotationDomainSnapshot>;
  addComment(annotationId: string, body: CreateCommentRequestDto): Promise<AnnotationDomainSnapshot>;
  deleteAnnotation?(annotationId: string): Promise<{ deletedId: string }>;
  exportAnnotations(modelId: string): Promise<ExportFileV1>;
  importAnnotations(modelId: string, body: ImportAnnotationsRequestDto): Promise<ImportAnnotationsResponseDto>;
  login(body: LoginRequestDto): Promise<AuthSessionResponseDto>;
  register(body: RegisterRequestDto): Promise<AuthSessionResponseDto>;
  requestUploadUrl(body: RequestModelUploadUrlDto): Promise<PresignedUploadResponseDto>;
  confirmUpload(modelId: string, body: ConfirmModelUploadDto): Promise<ModelSummaryDto>;
  setAccessToken(token: string | null): void;
  /** Set by the signed-in workspace. Called when the server refuses the access token of the current session. */
  onUnauthorized?: () => void;
}
