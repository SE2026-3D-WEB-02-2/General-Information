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
  private generation = 0;
  private readonly socket: SocketLike;
  private readonly modelId: string;
  private readonly store: AnnotationWorkspaceStore;
  private readonly api: WorkspaceApiPort;
  private readonly onError?: (error: unknown) => void;

  constructor(
    socket: SocketLike,
    modelId: string,
    store: AnnotationWorkspaceStore,
    api: WorkspaceApiPort,
    onError?: (error: unknown) => void,
  ) {
    this.socket = socket;
    this.modelId = modelId;
    this.store = store;
    this.api = api;
    this.onError = onError;
  }

  start(): void {
    if (this.handlers.size) return;
    const generation = this.generation;
    const reportError = (error: unknown) => {
      if (generation === this.generation) this.onError?.(error);
    };
    for (const type of ['annotation:created', 'annotation:updated', 'annotation:deleted', 'comment:created']) {
      const handler = (...args: unknown[]) => { void this.handleEvent(args[0] as ServerRealtimeEvent).catch(reportError); };
      this.handlers.set(type, handler);
      this.socket.on(type, handler);
    }
    // Socket.io fires `connect` on both the first connection and every reconnect.
    const connect = () => {
      void this.join().then(() => {
        if (generation === this.generation) return this.catchUp();
      }).catch(reportError);
    };
    this.handlers.set('connect', connect);
    this.socket.on('connect', connect);
    const connectError = (...args: unknown[]) => reportError(args[0]);
    this.handlers.set('connect_error', connectError);
    this.socket.on('connect_error', connectError);
    if (this.socket.connected !== false) connect();
  }

  stop(): void {
    this.generation += 1;
    this.syncing = null;
    for (const [type, handler] of this.handlers) this.socket.off(type, handler);
    this.handlers.clear();
  }

  async join(): Promise<void> {
    const generation = this.generation;
    const knownVersions = Object.fromEntries(this.store.getAnnotations().map((item) => [item.id, item.version]));
    const ack = await new Promise<RoomJoinAck>((resolve) => {
      this.socket.emit('room:join', { modelId: this.modelId, knownVersions }, resolve);
    });
    if (generation !== this.generation) return;
    if (!ack.ok) throw new Error(ack.errorCode ?? 'Không thể vào phòng review.');
    for (const item of ack.missedAnnotations ?? []) this.store.upsertSnapshot(item);
  }

  private async handleEvent(event: ServerRealtimeEvent): Promise<void> {
    if (!event || event.modelId !== this.modelId) return;
    if (event.type === 'annotation:deleted') {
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
    if (this.syncing) return this.syncing;
    const generation = this.generation;
    this.syncing = this.fetchPages(generation).finally(() => {
      if (generation === this.generation) this.syncing = null;
    });
    return this.syncing;
  }

  private async fetchPages(generation: number): Promise<void> {
    let cursor: string | undefined;
    let serverTime = this.lastSyncIso;
    do {
      const page = await this.api.listAnnotations(this.modelId, { updatedAfter: this.lastSyncIso, cursor, limit: 50 });
      if (generation !== this.generation) return;
      for (const item of page.items) this.store.upsertSnapshot(item);
      serverTime = page.serverTime;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    this.lastSyncIso = serverTime;
    this.store.clearMissedVersionGap();
  }

  getLastSyncIso(): string { return this.lastSyncIso; }
  getSnapshot(annotationId: string): AnnotationDomainSnapshot | undefined {
    return this.store.getAnnotations().find((item) => item.id === annotationId);
  }
}
