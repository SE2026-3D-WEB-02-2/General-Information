import { timingSafeEqual } from 'node:crypto';
import { MAX_API_JSON_BODY_BYTES, type ServerRealtimeEvent } from '@spriter/shared';
import { InMemoryAnnotationRepository } from '../modules/annotations/adapters/in-memory.repository.ts';
import { OperationalLogPurgeWorker } from '../modules/annotations/adapters/log-purge.worker.ts';
import {
  DEFAULT_MAX_PUBLISHED_HISTORY,
  SocketRealtimeGateway,
} from '../modules/annotations/adapters/socket-realtime.gateway.ts';
import { AnnotationService } from '../modules/annotations/domain/annotation.service.ts';
import {
  type AnnotationRepositoryPort,
  type ClockPort,
  type RealtimePublisherPort,
} from '../modules/annotations/domain/ports.ts';
import { AnnotationController } from '../modules/annotations/http/annotation.controller.ts';
import { InMemoryUserRepository } from '../modules/auth/adapters/in-memory-user.repository.ts';
import { AuthService } from '../modules/auth/domain/auth.service.ts';
import { type UserRepositoryPort } from '../modules/auth/domain/ports.ts';
import { AuthController } from '../modules/auth/http/auth.controller.ts';
import { InMemoryModelRevisionRepository } from '../modules/models/adapters/in-memory-revision.repository.ts';
import {
  InMemoryModelRepository,
  S3CompatiblePresignerAdapter,
} from '../modules/models/adapters/s3-presigned-storage.adapter.ts';
import { ModelService } from '../modules/models/domain/model.service.ts';
import {
  type ModelRepositoryPort,
  type ModelRevisionRepositoryPort,
  type ObjectStoragePresignerPort,
} from '../modules/models/domain/ports.ts';
import { ModelController } from '../modules/models/http/model.controller.ts';

export interface HttpRequestEnvelope {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | undefined>;
  headers?: {
    authorization?: string;
    internalToken?: string;
    contentType?: string;
    contentLength?: number;
  };
  body?: unknown;
}

export interface HttpResponseEnvelope {
  statusCode: number;
  body: unknown;
}

function timingSafeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SpriterApiApplicationOptions<
  TAnnotationRepo extends AnnotationRepositoryPort = InMemoryAnnotationRepository,
> {
  clock?: ClockPort;
  realtime?: RealtimePublisherPort;
  annotationRepo?: TAnnotationRepo;
  userRepo?: UserRepositoryPort;
  modelRepo?: ModelRepositoryPort;
  modelRevisionRepo?: ModelRevisionRepositoryPort;
  storage?: ObjectStoragePresignerPort;
  storagePresigner?: ObjectStoragePresignerPort;
  internalAdminToken?: string;
  recordPublishedHistory?: boolean;
  maxHistorySize?: number;
  onClose?: () => Promise<void>;
}

/**
 * Unified Hexagonal Backend Application wiring Auth ([A3]), Models ([A5]), and Annotations ([A1, A2, A4, A6]).
 * Can be invoked directly in fast unit/integration tests OR mounted onto Node's HTTP server.
 */
export class SpriterApiApplication<
  TAnnotationRepo extends AnnotationRepositoryPort = InMemoryAnnotationRepository,
> {
  public readonly annotationRepo: TAnnotationRepo;
  public readonly userRepo: UserRepositoryPort;
  public readonly modelRepo: ModelRepositoryPort;
  public readonly modelRevisionRepo: ModelRevisionRepositoryPort;
  public readonly realtimeGateway: SocketRealtimeGateway;
  public readonly purgeWorker: OperationalLogPurgeWorker;
  public readonly authService: AuthService;
  public readonly modelService: ModelService;
  public readonly annotationService: AnnotationService;

  public readonly authController: AuthController;
  public readonly modelController: ModelController;
  public readonly annotationController: AnnotationController;
  public readonly publishedEvents: ServerRealtimeEvent[] = [];
  private readonly internalAdminToken?: string;
  private readonly onClose?: () => Promise<void>;
  private closed = false;

  constructor(options?: SpriterApiApplicationOptions<TAnnotationRepo>) {
    const nowFn = options?.clock ? () => options.clock!.now() : () => new Date();
    const recordHistory = options?.recordPublishedHistory ?? true;
    const maxHistory = recordHistory
      ? Math.max(0, Math.floor(options?.maxHistorySize ?? DEFAULT_MAX_PUBLISHED_HISTORY))
      : 0;
    const configuredInternalToken = options?.internalAdminToken ?? process.env.INTERNAL_ADMIN_TOKEN;
    this.internalAdminToken =
      configuredInternalToken && configuredInternalToken.trim().length > 0
        ? configuredInternalToken.trim()
        : undefined;
    this.onClose = options?.onClose;

    const defaultInMemoryAnnotationRepo = options?.annotationRepo
      ? undefined
      : new InMemoryAnnotationRepository();
    this.annotationRepo = (options?.annotationRepo ??
      defaultInMemoryAnnotationRepo!) as TAnnotationRepo;
    this.userRepo = options?.userRepo ?? new InMemoryUserRepository();
    this.realtimeGateway = new SocketRealtimeGateway({
      recordHistory,
      maxHistorySize: maxHistory,
    });

    this.modelRepo =
      options?.modelRepo ??
      new InMemoryModelRepository((readyModel) => {
        if (this.annotationRepo instanceof InMemoryAnnotationRepository) {
          this.annotationRepo.seedModel(readyModel);
        }
      });

    this.modelRevisionRepo = options?.modelRevisionRepo ?? new InMemoryModelRevisionRepository();

    const realtime: RealtimePublisherPort = options?.realtime ?? {
      publishToModelRoom: (modelId, event) => {
        if (maxHistory > 0) {
          if (this.publishedEvents.length >= maxHistory) {
            this.publishedEvents.shift();
          }
          this.publishedEvents.push(event);
        }
        this.realtimeGateway.publishToModelRoom(modelId, event);
      },
    };

    this.authService = new AuthService(this.userRepo, undefined, nowFn);
    this.modelService = new ModelService(
      this.modelRepo,
      options?.storagePresigner ?? options?.storage ?? new S3CompatiblePresignerAdapter(),
      nowFn,
      { revisionRepo: this.modelRevisionRepo, annotationLookup: this.annotationRepo },
    );
    this.annotationService = new AnnotationService(
      this.annotationRepo,
      { now: nowFn },
      realtime,
    );

    this.realtimeGateway.bindServices({
      authService: this.authService,
      annotationService: this.annotationService,
    });
    this.purgeWorker = new OperationalLogPurgeWorker(this.annotationService, nowFn);

    this.authController = new AuthController(this.authService);
    this.modelController = new ModelController(this.modelService);
    this.annotationController = new AnnotationController(this.annotationService);
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.purgeWorker.stop();
    if (this.onClose) {
      await this.onClose();
    }
  }

  private hasValidInternalAdminToken(providedToken?: string): boolean {
    if (!this.internalAdminToken || !providedToken || providedToken.trim().length === 0) {
      return false;
    }
    return timingSafeTokenEquals(providedToken.trim(), this.internalAdminToken);
  }

  public async handleRequest(req: HttpRequestEnvelope): Promise<HttpResponseEnvelope> {
    // 1. Global 1MB API Body & Binary Upload Guard ([A5])
    const bodyGuard = this.modelController.checkDirectUploadGuard({
      contentType: req.headers?.contentType,
      contentLength: req.headers?.contentLength,
    });
    if (!bodyGuard.allowed) {
      return { statusCode: bodyGuard.statusCode, body: bodyGuard.body };
    }

    const cleanPath = req.path.split('?')[0]!;

    // 2. Public Health & Auth Endpoints
    if (req.method === 'GET' && cleanPath === '/health') {
      return { statusCode: 200, body: { status: 'ok' } };
    }
    if (req.method === 'POST' && cleanPath === '/api/v1/auth/register') {
      return this.authController.register({ body: (req.body ?? {}) as any });
    }
    if (req.method === 'POST' && cleanPath === '/api/v1/auth/login') {
      return this.authController.login({ body: (req.body ?? {}) as any });
    }
    if (req.method === 'GET' && cleanPath === '/api/v1/auth/me') {
      return this.authController.me({ authorizationHeader: req.headers?.authorization });
    }

    // 2b. Optional machine-to-machine internal admin token for operational endpoints ONLY
    const isMetricsRoute =
      req.method === 'GET' && (cleanPath === '/metrics' || cleanPath === '/api/v1/metrics');
    const isPurgeRoute =
      req.method === 'POST' && cleanPath === '/api/v1/internal/audit-logs/purge';

    if ((isMetricsRoute || isPurgeRoute) && this.hasValidInternalAdminToken(req.headers?.internalToken)) {
      if (isMetricsRoute) {
        return {
          statusCode: 200,
          body: await this.annotationService.getOperationalTelemetryAsync(),
        };
      }
      const summary = await this.purgeWorker.runOnce();
      return { statusCode: 200, body: summary };
    }

    // 3. Protected Routes require valid Bearer JWT ([A3])
    const auth = await this.authController.authenticateBearer(req.headers?.authorization);
    if (!auth.authenticated) {
      return auth.errorResponse;
    }
    const actor = auth.user;

    // 3b. Protected Operational Telemetry ([A10]) & Audit Log Purge ([A9]) — PROJECT_LEAD only
    if (isMetricsRoute || isPurgeRoute) {
      if (actor.role !== 'PROJECT_LEAD') {
        return {
          statusCode: 403,
          body: {
            errorCode: 'FORBIDDEN_OPERATION',
            message: 'Only PROJECT_LEAD may access operational telemetry or audit purge endpoints.',
          },
        };
      }
      if (isMetricsRoute) {
        return {
          statusCode: 200,
          body: await this.annotationService.getOperationalTelemetryAsync(),
        };
      }
      const summary = await this.purgeWorker.runOnce();
      return { statusCode: 200, body: summary };
    }

    // Every parameterized route is /api/v1/(models|annotations)/<id>[/...], so decode <id> once here.
    let routeId = '';
    const rawRouteId = /^\/api\/v1\/(?:models|annotations)\/([^/]+)/.exec(cleanPath)?.[1];
    if (rawRouteId !== undefined) {
      try {
        routeId = decodeURIComponent(rawRouteId);
      } catch {
        return {
          statusCode: 400,
          body: { errorCode: 'VALIDATION_FAILED', message: 'Malformed percent-encoding in URL path.' },
        };
      }
    }

    // 4. Models & Presigned Upload Routes ([A5])
    if (req.method === 'GET' && cleanPath === '/api/v1/models') {
      return this.modelController.listModels();
    }
    if (req.method === 'POST' && cleanPath === '/api/v1/models/upload-url') {
      return this.modelController.requestUploadUrl({
        actorId: actor.id,
        headers: req.headers,
        body: (req.body ?? {}) as any,
      });
    }

    if (req.method === 'POST' && /^\/api\/v1\/models\/[^/]+\/confirm$/.test(cleanPath)) {
      return this.modelController.confirmUpload({
        params: { id: routeId },
        actorId: actor.id,
        actorRole: actor.role,
        body: (req.body ?? {}) as any,
      });
    }

    if (/^\/api\/v1\/models\/[^/]+\/revisions$/.test(cleanPath)) {
      if (req.method === 'GET') {
        return this.modelController.listRevisions({ params: { modelId: routeId } });
      }
      if (req.method === 'POST') {
        return this.modelController.createRevision({
          params: { modelId: routeId },
          actorId: actor.id,
          actorName: actor.name,
          body: (req.body ?? {}) as any,
        });
      }
    }

    // 5. Export / Import Routes ([A6]) — supports both canonical contract paths (/models/:id/export|import)
    // and nested paths (/models/:id/annotations/export|import) used by HttpAnnotationApi.
    const isExportRoute = /^\/api\/v1\/models\/[^/]+(?:\/annotations)?\/export$/.test(cleanPath);
    if (req.method === 'GET' && isExportRoute) {
      return this.annotationController.exportAnnotations({
        params: { modelId: routeId },
      });
    }

    const isImportRoute = /^\/api\/v1\/models\/[^/]+(?:\/annotations)?\/import$/.test(cleanPath);
    if (req.method === 'POST' && isImportRoute) {
      return this.annotationController.importAnnotations({
        params: { modelId: routeId },
        actorId: actor.id,
        actorRole: actor.role,
        actorName: actor.name,
        body: (req.body ?? {}) as any,
      });
    }

    // 6. Model Annotations List & Create ([A4])
    if (/^\/api\/v1\/models\/[^/]+\/annotations$/.test(cleanPath)) {
      if (req.method === 'GET') {
        return this.annotationController.listAnnotations({
          params: { modelId: routeId },
          query: {
            status: req.query?.status as any,
            cursor: req.query?.cursor,
            limit: req.query?.limit ? Number(req.query.limit) : undefined,
            updatedAfter: req.query?.updatedAfter,
          },
        });
      }
      if (req.method === 'POST') {
        return this.annotationController.createAnnotation({
          params: { modelId: routeId },
          actorId: actor.id,
          actorName: actor.name,
          body: (req.body ?? {}) as any,
        });
      }
    }

    if (req.method === 'GET' && /^\/api\/v1\/models\/[^/]+$/.test(cleanPath)) {
      return this.modelController.getModel({ params: { id: routeId } });
    }

    // 7. Annotation Comments, Patch OCC & Delete ([A2, A3, A4])
    if (req.method === 'POST' && /^\/api\/v1\/annotations\/[^/]+\/comments$/.test(cleanPath)) {
      return this.annotationController.addComment({
        params: { id: routeId },
        actorId: actor.id,
        actorName: actor.name,
        body: (req.body ?? {}) as any,
      });
    }

    if (/^\/api\/v1\/annotations\/[^/]+$/.test(cleanPath)) {
      if (req.method === 'PATCH') {
        return this.annotationController.patchAnnotation({
          params: { id: routeId },
          actorId: actor.id,
          actorRole: actor.role,
          body: (req.body ?? {}) as any,
        });
      }
      if (req.method === 'DELETE') {
        return this.annotationController.deleteAnnotation({
          params: { id: routeId },
          actorId: actor.id,
          actorRole: actor.role,
        });
      }
    }

    return {
      statusCode: 404,
      body: { errorCode: 'NOT_FOUND', message: `Route ${req.method} ${cleanPath} not found.` },
    };
  }
}

export { MAX_API_JSON_BODY_BYTES };
