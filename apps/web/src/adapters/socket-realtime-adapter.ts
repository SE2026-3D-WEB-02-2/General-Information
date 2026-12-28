import type {
  AnnotationDomainSnapshot,
  RoomJoinAck,
  RoomJoinPayload,
  ServerRealtimeEvent,
} from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../app/annotation-store.ts';
import type { WorkspaceApiPort } from '../features/annotations/workspace-ports.ts';

export interface SocketLike {
  readonly connected?: boolean;
  on(event: string, handler: (...args: unknown[]) => void): void;
  off(event: string, handler: (...args: unknown[]) => void): void;
  emit(event: string, payload: RoomJoinPayload, ack: (response: RoomJoinAck) => void): void;
}

/** Socket.io transport adapter; a SocketLike fake can be injected for isolated tests. */
export class SocketRealtimeAdapter {
  private readonly handlers = new Map<string, (...args: unknown[]) => void>();
  private lastSyncIso = new Date(0).toISOString();
  private syncing: Promise<void> | null = null;
  /** Set when a catch-up is requested during another one, which may already have read past the change. */
  private catchUpAgain = false;
  /** Pins deleted since the current catch-up pass started: a page read before the deletion must not restore them. */
  private deletedDuringSync = new Set<string>();
  private lifetime = new AbortController();
  private readonly socket: SocketLike;
  private readonly modelId: string;
  private readonly store: AnnotationWorkspaceStore;
  private readonly api: WorkspaceApiPort;
  private readonly onError?: (error: unknown) => void;
  private readonly onSynchronized?: () => void;
  private readonly onAnnotationDeleted?: (annotationId: string) => void;

  constructor(
    socket: SocketLike,
    modelId: string,
    store: AnnotationWorkspaceStore,
    api: WorkspaceApiPort,
    onError?: (error: unknown) => void,
    onSynchronized?: () => void,
    onAnnotationDeleted?: (annotationId: string) => void,
  ) {
    this.socket = socket;
    this.modelId = modelId;
    this.store = store;
    this.api = api;
    this.onError = onError;
    this.onSynchronized = onSynchronized;
    this.onAnnotationDeleted = onAnnotationDeleted;
  }

  start(): void {
    if (this.handlers.size) return;
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    const onError = (error: unknown) => { if (!signal.aborted) this.onError?.(error); };
    for (const type of ['annotation:created', 'annotation:updated', 'annotation:deleted', 'comment:created']) {
      const handler = (...args: unknown[]) => {
        if (!signal.aborted) void this.handleEvent(args[0] as ServerRealtimeEvent).catch(onError);
      };
      this.handlers.set(type, handler);
      this.socket.on(type, handler);
    }
    // Socket.io fires `connect` on both the first connection and every reconnect.
    const connect = () => {
      void this.join().then(() => {
        if (!signal.aborted) return this.catchUp();
      }).catch(onError);
    };
    this.handlers.set('connect', connect);
    this.socket.on('connect', connect);
    const connectError = (...args: unknown[]) => onError(args[0]);
    this.handlers.set('connect_error', connectError);
    this.socket.on('connect_error', connectError);
    if (this.socket.connected !== false) connect();
  }

  stop(): void {
    this.lifetime.abort();
    this.syncing = null;
    this.catchUpAgain = false;
    for (const [type, handler] of this.handlers) this.socket.off(type, handler);
    this.handlers.clear();
  }

  async join(): Promise<void> {
    const { signal } = this.lifetime;
    if (signal.aborted) return;
    const knownVersions = Object.fromEntries(this.store.getAnnotations().map((item) => [item.id, item.version]));
    const ack = await new Promise<RoomJoinAck>((resolve) => {
      this.socket.emit('room:join', { modelId: this.modelId, knownVersions }, resolve);
    });
    if (signal.aborted) return;
    if (!ack.ok) throw new Error(ack.errorCode ?? 'Không thể vào phòng review.');
    this.store.upsertMany(ack.missedAnnotations ?? []);
  }

  private async handleEvent(event: ServerRealtimeEvent): Promise<void> {
    if (!event || event.modelId !== this.modelId) return;
    if (event.type === 'annotation:deleted') {
      this.deletedDuringSync.add(event.annotationId);
      this.onAnnotationDeleted?.(event.annotationId);
      this.store.removeAnnotation(event.annotationId);
      return;
    }
    if (event.type === 'annotation:created') {
      this.store.upsertSnapshot(event.annotation);
      return;
    }
    if (event.type === 'annotation:updated') {
      const decision = this.store.handleRealtimeUpdate(event.previousVersion, event.annotation);
      if (decision === 'APPLY_AND_FETCH_GAP') await this.catchUp();
      return;
    }
    // A comment event carries only the new comment. Fetch a full snapshot to keep
    // thread and version state consistent with HTTP and annotation:updated events.
    const current = this.store.getAnnotations().find((item) => item.id === event.annotationId);
    if (!current || event.annotationVersion > current.version) await this.catchUp();
  }

  async catchUp(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    if (this.syncing) {
      this.catchUpAgain = true;
      return this.syncing;
    }
    const syncing = this.runCatchUp(this.lifetime.signal).finally(() => {
      if (this.syncing === syncing) this.syncing = null;
    });
    this.syncing = syncing;
    return syncing;
  }

  private async runCatchUp(signal: AbortSignal): Promise<void> {
    do {
      this.catchUpAgain = false;
      try {
        await this.fetchPages(signal);
      } catch (error) {
        if (signal.aborted || !this.catchUpAgain) throw error;
      }
    } while (!signal.aborted && this.catchUpAgain);
    if (signal.aborted) return;
    this.store.clearMissedVersionGap();
    if (this.socket.connected !== false) this.onSynchronized?.();
  }

  private async fetchPages(signal: AbortSignal): Promise<void> {
    this.deletedDuringSync.clear();
    let cursor: string | undefined;
    let firstPageServerTime: string | undefined;
    do {
      const page = await this.api.listAnnotations(this.modelId, { updatedAfter: this.lastSyncIso, cursor, limit: 200 });
      if (signal.aborted) return;
      this.store.upsertMany(page.items.filter((item) => !this.deletedDuringSync.has(item.id)));
      // A pin on an earlier page may change while later pages load, so the next sync starts from the first page.
      firstPageServerTime ??= page.serverTime;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    this.lastSyncIso = firstPageServerTime;
  }

  getLastSyncIso(): string { return this.lastSyncIso; }
  getSnapshot(annotationId: string): AnnotationDomainSnapshot | undefined {
    return this.store.getAnnotations().find((item) => item.id === annotationId);
  }
}
