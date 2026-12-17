import {
  type AnnotationDomainSnapshot,
  type RoomJoinAck,
  type RoomJoinPayload,
  type ServerRealtimeEvent,
  type SocketHandshakeAuth,
} from '@spriter/shared';
import { AuthService } from '../../auth/domain/auth.service.ts';
import { AnnotationService } from '../domain/annotation.service.ts';
import { type RealtimePublisherPort } from '../domain/ports.ts';

export interface RealtimeClientSubscriber {
  readonly socketId: string;
  onEvent: (event: ServerRealtimeEvent) => void;
}

export interface ExternalSocketIoLikeServer {
  to(room: string): { emit(eventName: string, payload: unknown): void };
}

export const DEFAULT_MAX_PUBLISHED_HISTORY = 1_000;

/**
 * [A7] Socket.io Realtime Gateway (`room = model:{modelId}`).
 * - Authenticates handshake token (`SocketHandshakeAuth`).
 * - Verifies target model on `room:join` and computes missed-event catch-up (`missedAnnotations`) from `knownVersions`.
 * - Broadcasts `ServerRealtimeEvent` ONLY after DB transaction commits.
 * - Bounds `publishedHistory` to `maxHistorySize` (or `0` when `recordHistory: false` in live production).
 */
export class SocketRealtimeGateway implements RealtimePublisherPort {
  private readonly roomSubscribers = new Map<string, Map<string, (event: ServerRealtimeEvent) => void>>();
  private readonly publishedHistory: Array<{ room: string; event: ServerRealtimeEvent }> = [];
  private readonly maxHistorySize: number;
  private authService?: AuthService;
  private annotationService?: AnnotationService;
  private externalIo?: ExternalSocketIoLikeServer;

  constructor(options?: { recordHistory?: boolean; maxHistorySize?: number }) {
    if (options?.recordHistory === false) {
      this.maxHistorySize = 0;
    } else {
      const requested = options?.maxHistorySize ?? DEFAULT_MAX_PUBLISHED_HISTORY;
      this.maxHistorySize = Math.max(0, Math.floor(requested));
    }
  }

  public bindServices(deps: {
    authService: AuthService;
    annotationService: AnnotationService;
    externalIo?: ExternalSocketIoLikeServer;
  }): void {
    this.authService = deps.authService;
    this.annotationService = deps.annotationService;
    this.externalIo = deps.externalIo;
  }

  public attachExternalIo(externalIo: ExternalSocketIoLikeServer | undefined): void {
    this.externalIo = externalIo;
  }

  public static getRoomName(modelId: string): string {
    return `model:${modelId}`;
  }

  public publishToModelRoom(modelId: string, event: ServerRealtimeEvent): void {
    const room = SocketRealtimeGateway.getRoomName(modelId);
    if (this.maxHistorySize > 0) {
      if (this.publishedHistory.length >= this.maxHistorySize) {
        this.publishedHistory.shift();
      }
      this.publishedHistory.push({ room, event });
    }

    // 1. Broadcast to in-process subscribers
    const subs = this.roomSubscribers.get(room);
    if (subs) {
      for (const listener of subs.values()) {
        listener(event);
      }
    }

    // 2. Broadcast to external Socket.io server if attached
    if (this.externalIo) {
      this.externalIo.to(room).emit(event.type, event);
    }
  }

  public getPublishedHistory(): ReadonlyArray<{ room: string; event: ServerRealtimeEvent }> {
    return this.publishedHistory;
  }

  /**
   * Handles a client `room:join` request with JWT verification, model check, and `knownVersions` catch-up sync.
   * When `knownVersions` includes annotation IDs that no longer exist on the server for `modelId`
   * (e.g., deleted while the client was offline), emits `annotation:deleted` catch-up events to the
   * reconnecting client via `onCatchUpEvent` (or `onEvent` for in-process subscribers).
   */
  public async joinModelRoom(params: {
    socketId: string;
    auth: SocketHandshakeAuth;
    payload: RoomJoinPayload;
    onEvent?: (event: ServerRealtimeEvent) => void;
    onCatchUpEvent?: (event: ServerRealtimeEvent) => void;
  }): Promise<RoomJoinAck> {
    const nowIso = new Date().toISOString();
    if (!this.authService || !this.annotationService) {
      throw new Error('SocketRealtimeGateway.bindServices() must be called before joinModelRoom.');
    }

    let user;
    try {
      user = await this.authService.getAuthenticatedUser(params.auth.token);
    } catch {
      return {
        ok: false,
        room: '',
        serverTime: nowIso,
        errorCode: 'UNAUTHORIZED',
      };
    }
    if (!user) {
      return {
        ok: false,
        room: '',
        serverTime: nowIso,
        errorCode: 'UNAUTHORIZED',
      };
    }

    let exportCheck;
    try {
      exportCheck = await this.annotationService.exportModelAnnotations(params.payload.modelId);
    } catch {
      return {
        ok: false,
        room: '',
        serverTime: nowIso,
      };
    }
    if (exportCheck.status === 'MODEL_NOT_FOUND') {
      return {
        ok: false,
        room: '',
        serverTime: nowIso,
        errorCode: 'MODEL_NOT_FOUND',
      };
    }

    const room = SocketRealtimeGateway.getRoomName(params.payload.modelId);
    if (params.onEvent) {
      let subs = this.roomSubscribers.get(room);
      if (!subs) {
        subs = new Map();
        this.roomSubscribers.set(room, subs);
      }
      subs.set(params.socketId, params.onEvent);
    }

    // Compute catch-up delta (updates + offline deletions) if client supplied `knownVersions` upon reconnect
    let missedAnnotations: AnnotationDomainSnapshot[] | undefined = undefined;
    const knownVersions = params.payload.knownVersions;
    if (knownVersions && typeof knownVersions === 'object' && !Array.isArray(knownVersions)) {
      const serverAnnotationIds = new Set<string>();
      missedAnnotations = [];
      for (const serverAnn of exportCheck.data.annotations) {
        serverAnnotationIds.add(serverAnn.id);
        const clientKnownVersion = knownVersions[serverAnn.id] ?? 0;
        if (serverAnn.version > clientKnownVersion) {
          missedAnnotations.push(serverAnn);
        }
      }

      const emitCatchUp = params.onCatchUpEvent ?? params.onEvent;
      if (emitCatchUp) {
        for (const knownId of Object.keys(knownVersions)) {
          if (knownId && !serverAnnotationIds.has(knownId)) {
            emitCatchUp({
              type: 'annotation:deleted',
              eventId: `evt-catchup-del-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              modelId: params.payload.modelId,
              emittedAt: nowIso,
              annotationId: knownId,
            });
          }
        }
      }
    }

    return {
      ok: true,
      room,
      serverTime: nowIso,
      ...(missedAnnotations ? { missedAnnotations } : {}),
    };
  }

  public leaveModelRoom(socketId: string, modelId: string): void {
    const room = SocketRealtimeGateway.getRoomName(modelId);
    this.roomSubscribers.get(room)?.delete(socketId);
  }
}
