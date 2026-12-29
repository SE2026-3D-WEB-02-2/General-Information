import type {
  AnnotationDomainSnapshot,
  ModelSummaryDto,
  ViewportBridge,
} from '@spriter/shared';
import type { ConflictContext } from './annotation-store.ts';

export type LiveModelSessionMode = 'live' | 'demo';

export interface ModelUrlResolverPort {
  getModel?(modelId: string): Promise<ModelSummaryDto>;
}

export interface LiveModelSessionState {
  activeModelId: string;
  modelName: string;
  /** Empty while a `live` session has no model yet (before the first load, after logout). */
  modelUrl: string;
  isRefreshingUrl: boolean;
  urlError: string | null;
  viewportNotice: string | null;
  urlRefreshCount: number;
}

export interface LiveModelSessionStorePort {
  recordConflict(conflict: ConflictContext): void;
  clearAll(): void;
}

export interface HandleDragConflictOptions {
  /**
   * Opt-in flag to also forward the conflict into `AnnotationWorkspaceStore.recordConflict(...)`.
   * Defaults to `false` so callers without a store-driven conflict modal consumer do not leave
   * an orphaned `activeConflict` stuck in the store.
   */
  recordInStore?: boolean;
}

export interface LiveModelSessionOptions {
  mode: LiveModelSessionMode;
  initialModelId: string;
  initialModelName?: string;
  fallbackModelUrl: string;
  resolver?: ModelUrlResolverPort;
  store?: LiveModelSessionStorePort;
  bridge?: Pick<ViewportBridge, 'setPlacementMode'>;
  revokeObjectUrl?: (url: string) => void;
}

const DEFAULT_MODEL_NAME = 'turbine_housing_v1.glb';

function defaultRevokeObjectUrl(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

function isBlobUrl(url: string): boolean {
  return url.startsWith('blob:');
}

function formatErrorMessage(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message.trim() : String(error ?? '').trim();
  return detail ? `${prefix}: ${detail}` : `${prefix}. Please try again.`;
}

/**
 * Pure TypeScript headless controller (Node-testable, zero DOM/WebGL/Three.js dependency)
 * coordinating the reactive 3D model URL lifecycle across live and demo modes:
 * - Initial model hydration & race-safe model switching (`loadModel`)
 * - Immediate uploaded model switching + blob URL lifecycle (`handleModelUploaded`)
 * - Deduplicated `403 URL_EXPIRED` presigned URL recovery (`requestNewUrl`)
 * - Unified viewport notice & 409 pin drag conflict forwarding (`reportViewportNotice`, `handleDragConflict`)
 * - Clean logout teardown & unmount disposal (`resetOnLogout`, `dispose`)
 */
export class LiveModelSessionController {
  private readonly mode: LiveModelSessionMode;
  private readonly defaultModelId: string;
  private readonly defaultModelName: string;
  private readonly fallbackModelUrl: string;
  /** `modelUrl` while no model is loaded: empty in `live` mode, so the demo model never flashes before the real one. */
  private readonly idleModelUrl: string;
  private readonly resolver: ModelUrlResolverPort | undefined;
  private readonly store: LiveModelSessionStorePort | undefined;
  private readonly bridge: Pick<ViewportBridge, 'setPlacementMode'> | undefined;
  private readonly revokeObjectUrlFn: (url: string) => void;

  private readonly listeners = new Set<() => void>();
  private state: LiveModelSessionState;
  private ownedBlobUrl: string | null = null;
  private operationSeq = 0;
  private inFlightRefresh: Promise<string | null> | null = null;

  constructor(options: LiveModelSessionOptions) {
    this.mode = options.mode;
    this.defaultModelId = options.initialModelId;
    this.defaultModelName = options.initialModelName?.trim() || DEFAULT_MODEL_NAME;
    this.fallbackModelUrl = options.fallbackModelUrl;
    this.idleModelUrl = this.mode === 'live' ? '' : this.fallbackModelUrl;
    this.resolver = options.resolver;
    this.store = options.store;
    this.bridge = options.bridge;
    this.revokeObjectUrlFn = options.revokeObjectUrl ?? defaultRevokeObjectUrl;

    this.state = Object.freeze({
      activeModelId: this.defaultModelId,
      modelName: this.defaultModelName,
      modelUrl: this.idleModelUrl,
      isRefreshingUrl: false,
      urlError: null,
      viewportNotice: null,
      urlRefreshCount: 0,
    });
  }

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public readonly getSnapshot = (): LiveModelSessionState => this.state;

  /**
   * Hydrates or switches the active 3D model.
   * - In `live` mode with `resolver.getModel`, fetches `ModelSummaryDto` and applies `downloadUrl || fallbackModelUrl`.
   * - In `demo` mode (or when `getModel` is absent), updates `activeModelId` with `fallbackModelUrl`
   *   and sets `modelName` to `fallbackName` (if provided), `defaultModelName` (for the initial model ID),
   *   or `modelId` — never carrying over an unrelated previous model's filename.
   * - Race-safe: stale resolutions or rejections from superseded calls are ignored.
   */
  public readonly loadModel = async (
    modelId: string,
    fallbackName?: string,
  ): Promise<void> => {
    const normalizedId = modelId.trim();
    if (!normalizedId) {
      this.setState({
        isRefreshingUrl: false,
        urlError: 'Unable to load 3D model: model ID is empty.',
      });
      return;
    }

    const seq = ++this.operationSeq;
    this.inFlightRefresh = null;

    if (this.mode !== 'live' || typeof this.resolver?.getModel !== 'function') {
      const resolvedFallbackName =
        fallbackName?.trim() ||
        (normalizedId === this.defaultModelId ? this.defaultModelName : normalizedId);
      this.revokeOwnedBlobUrl();
      this.setState({
        activeModelId: normalizedId,
        modelName: resolvedFallbackName,
        modelUrl: this.fallbackModelUrl,
        isRefreshingUrl: false,
        urlError: null,
      });
      return;
    }

    this.setState({
      isRefreshingUrl: true,
      urlError: null,
    });

    try {
      const model = await this.resolver.getModel(normalizedId);
      if (seq !== this.operationSeq) {
        return;
      }

      const resolvedId = model.id?.trim() || normalizedId;
      const resolvedName =
        model.name?.trim() ||
        fallbackName?.trim() ||
        (resolvedId === this.defaultModelId ? this.defaultModelName : resolvedId);
      const resolvedUrl = model.downloadUrl?.trim() || this.fallbackModelUrl;
      this.revokeOwnedBlobUrl();
      this.setState({
        activeModelId: resolvedId,
        modelName: resolvedName,
        modelUrl: resolvedUrl,
        isRefreshingUrl: false,
        urlError: null,
      });
    } catch (error) {
      if (seq !== this.operationSeq) {
        return;
      }

      this.setState({
        isRefreshingUrl: false,
        urlError: formatErrorMessage(`Unable to load 3D model "${normalizedId}"`, error),
      });
    }
  };

  /**
   * Immediately switches the active 3D viewport to a newly uploaded model (`UI-03`).
   * Prefers `model.downloadUrl`, falling back to `localObjectUrl`, then `fallbackModelUrl`.
   *
   * **Ownership contract:** Passing `localObjectUrl` transfers ownership of that object URL
   * to `LiveModelSessionController`. Any previously adopted blob URL is revoked when replaced,
   * and if `model.downloadUrl` takes precedence while `localObjectUrl` is a distinct `blob:` URL,
   * the superseded `localObjectUrl` is revoked immediately via `revokeObjectUrl` so callers
   * cannot leak blob memory.
   */
  public readonly handleModelUploaded = (
    model: ModelSummaryDto,
    localObjectUrl?: string,
  ): void => {
    this.operationSeq += 1;
    this.inFlightRefresh = null;

    const downloadUrl = model.downloadUrl?.trim() || '';
    const localUrl = localObjectUrl?.trim() || '';
    const nextUrl = downloadUrl || localUrl || this.fallbackModelUrl;
    const nextOwnedBlobUrl = !downloadUrl && localUrl ? localUrl : null;

    const previousOwnedBlobUrl = this.ownedBlobUrl;
    this.ownedBlobUrl = nextOwnedBlobUrl;
    if (previousOwnedBlobUrl && previousOwnedBlobUrl !== nextOwnedBlobUrl) {
      this.revokeObjectUrlFn(previousOwnedBlobUrl);
    }
    if (
      downloadUrl &&
      isBlobUrl(localUrl) &&
      localUrl !== downloadUrl &&
      localUrl !== previousOwnedBlobUrl
    ) {
      this.revokeObjectUrlFn(localUrl);
    }

    this.setState({
      activeModelId: model.id,
      modelName: model.name?.trim() || this.defaultModelName,
      modelUrl: nextUrl,
      isRefreshingUrl: false,
      urlError: null,
    });
  };

  /**
   * Recovers from `403 URL_EXPIRED` by requesting a fresh presigned download URL (`P0-2`).
   * Concurrent calls while a refresh is already in flight share the same promise.
   */
  public readonly requestNewUrl = (): Promise<string | null> => {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    if (typeof this.resolver?.getModel !== 'function') {
      this.setState({
        isRefreshingUrl: false,
        urlError: 'Unable to refresh model URL: model resolver is unavailable.',
      });
      return Promise.resolve(null);
    }

    const resolver = this.resolver;
    const seq = ++this.operationSeq;
    const targetModelId = this.state.activeModelId;

    this.setState({
      isRefreshingUrl: true,
      urlError: null,
    });

    const refreshPromise = this.executeUrlRefresh(resolver, targetModelId, seq).finally(() => {
      if (this.inFlightRefresh === refreshPromise) {
        this.inFlightRefresh = null;
      }
    });

    this.inFlightRefresh = refreshPromise;
    return refreshPromise;
  };

  private async executeUrlRefresh(
    resolver: ModelUrlResolverPort,
    targetModelId: string,
    seq: number,
  ): Promise<string | null> {
    try {
      const model = await resolver.getModel!(targetModelId);
      if (seq !== this.operationSeq) {
        return null;
      }

      const freshUrl = model.downloadUrl?.trim() || '';
      if (!freshUrl) {
        this.setState({
          isRefreshingUrl: false,
          urlError: `Unable to refresh model URL for "${targetModelId}": server did not return a download URL.`,
        });
        return null;
      }

      this.revokeOwnedBlobUrl();
      this.setState({
        activeModelId: model.id?.trim() || targetModelId,
        modelName: model.name?.trim() || this.state.modelName,
        modelUrl: freshUrl,
        isRefreshingUrl: false,
        urlError: null,
        urlRefreshCount: this.state.urlRefreshCount + 1,
      });
      return freshUrl;
    } catch (error) {
      if (seq !== this.operationSeq) {
        return null;
      }

      this.setState({
        isRefreshingUrl: false,
        urlError: formatErrorMessage(`Unable to refresh model URL for "${targetModelId}"`, error),
      });
      return null;
    }
  }

  /**
   * Surfaces messages emitted by `<ModelViewport onNotice={...} />` into workspace state (`UI-12`).
   */
  public readonly reportViewportNotice = (message: string): void => {
    const trimmed = message.trim();
    this.setState({
      viewportNotice: trimmed.length > 0 ? trimmed : null,
    });
  };

  public readonly clearViewportNotice = (): void => {
    this.setState({ viewportNotice: null });
  };

  /**
   * Unified 409 drag-conflict seam (`UI-12`): surfaces a clean `viewportNotice` by default
   * without leaving an orphaned `activeConflict` stuck in `AnnotationWorkspaceStore`.
   *
   * Pass `{ recordInStore: true }` as the 4th argument to opt into forwarding the cloned
   * conflict payload to `store.recordConflict(...)` once a UI component consumes
   * `store.getActiveConflict()`.
   */
  public readonly handleDragConflict = (
    serverSnapshot: AnnotationDomainSnapshot,
    attemptedPatch?: ConflictContext['attemptedPatch'],
    noticeMessage?: string,
    options?: HandleDragConflictOptions,
  ): void => {
    if (options?.recordInStore && this.store) {
      const clonedSnapshot = structuredClone(serverSnapshot);
      const clonedPatch = attemptedPatch ? structuredClone(attemptedPatch) : {};

      this.store.recordConflict({
        annotationId: clonedSnapshot.id,
        attemptedPatch: clonedPatch,
        serverSnapshot: clonedSnapshot,
      });
    }

    const resolvedNotice =
      noticeMessage?.trim() ||
      `Annotation conflict (v${serverSnapshot.version}): updated by another user. Review latest server version.`;

    this.setState({ viewportNotice: resolvedNotice });
  };

  /**
   * Resets model session, cancels stale async loads, revokes any owned blob URL,
   * clears store annotations/conflicts, and disables 3D placement mode (`UI-02`).
   */
  public readonly resetOnLogout = (): void => {
    this.operationSeq += 1;
    this.inFlightRefresh = null;
    this.revokeOwnedBlobUrl();
    this.bridge?.setPlacementMode(false);
    this.store?.clearAll();

    this.setState({
      activeModelId: this.defaultModelId,
      modelName: this.defaultModelName,
      modelUrl: this.idleModelUrl,
      isRefreshingUrl: false,
      urlError: null,
      viewportNotice: null,
      urlRefreshCount: 0,
    });
  };

  /**
   * Releases owned blob URLs and invalidates in-flight async work on unmount.
   * Safe under React StrictMode remounts (does not permanently detach subscribers).
   */
  public readonly dispose = (): void => {
    this.operationSeq += 1;
    this.inFlightRefresh = null;
    const revokedUrl = this.revokeOwnedBlobUrl();

    if (revokedUrl !== null && this.state.modelUrl === revokedUrl) {
      this.setState({
        modelUrl: this.idleModelUrl,
        isRefreshingUrl: false,
      });
    } else if (this.state.isRefreshingUrl) {
      this.setState({ isRefreshingUrl: false });
    }
  };

  private revokeOwnedBlobUrl(): string | null {
    if (!this.ownedBlobUrl) {
      return null;
    }
    const urlToRevoke = this.ownedBlobUrl;
    this.ownedBlobUrl = null;
    this.revokeObjectUrlFn(urlToRevoke);
    return urlToRevoke;
  }

  private setState(patch: Partial<LiveModelSessionState>): void {
    const next: LiveModelSessionState = {
      ...this.state,
      ...patch,
    };

    if (
      next.activeModelId === this.state.activeModelId &&
      next.modelName === this.state.modelName &&
      next.modelUrl === this.state.modelUrl &&
      next.isRefreshingUrl === this.state.isRefreshingUrl &&
      next.urlError === this.state.urlError &&
      next.viewportNotice === this.state.viewportNotice &&
      next.urlRefreshCount === this.state.urlRefreshCount
    ) {
      return;
    }

    this.state = Object.freeze(next);
    for (const listener of this.listeners) {
      listener();
    }
  }
}
