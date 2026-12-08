import {
  type CameraState,
  type SurfacePick,
  type ViewportBridge,
  type ViewportPinMarker,
  validateSurfacePick,
} from './bridge.ts';
import { isValidCameraState } from './camera-focus.ts';
import { diffPins } from './pin-diff.ts';

export type CameraDriver = (cameraState: CameraState, annotationId?: string) => void;

export interface PinDiffSummary {
  added: string[];
  updated: string[];
  removed: string[];
}

export interface ViewportSnapshot {
  readonly pins: ReadonlyArray<ViewportPinMarker>;
  readonly placementMode: boolean;
  readonly lastDiff: PinDiffSummary;
  readonly revision: number;
}

/**
 * Real ViewportBridge implementation for the three.js viewport (Stream B).
 * It holds no three.js objects: the React canvas subscribes to snapshots
 * (useSyncExternalStore) and registers a camera driver once the model is framed.
 *
 * Invariants:
 * - setPins() only changes pin state; it never touches the camera (no camera reset on realtime updates).
 * - Surface picks reach handlers only while placement mode is on and only when validateSurfacePick passes.
 */
export class ThreeViewportBridge implements ViewportBridge {
  private readonly pickHandlers = new Set<(pick: SurfacePick) => void>();
  private readonly pinSelectHandlers = new Set<(annotationId: string) => void>();
  private readonly listeners = new Set<() => void>();
  private pinsById = new Map<string, ViewportPinMarker>();
  private cameraDriver: CameraDriver | null = null;
  private pendingFocus: { cameraState: CameraState; annotationId?: string } | null = null;
  private snapshot: ViewportSnapshot = {
    pins: [],
    placementMode: false,
    lastDiff: { added: [], updated: [], removed: [] },
    revision: 0,
  };

  // --- ViewportBridge (called by the workspace store / UI) ---

  public onSurfacePicked(handler: (pick: SurfacePick) => void): () => void {
    this.pickHandlers.add(handler);
    return () => this.pickHandlers.delete(handler);
  }

  public onPinSelected(handler: (annotationId: string) => void): () => void {
    this.pinSelectHandlers.add(handler);
    return () => this.pinSelectHandlers.delete(handler);
  }

  public setPins(pins: ReadonlyArray<ViewportPinMarker>): void {
    const diff = diffPins(this.pinsById, pins);
    this.dropStalePendingFocus(diff.byId);
    const orderChanged = diff.ordered.some((p, i) => this.snapshot.pins[i] !== p);
    if (diff.added.length === 0 && diff.updated.length === 0 && diff.removed.length === 0 && !orderChanged) {
      return;
    }
    this.pinsById = diff.byId;
    this.publish({
      pins: diff.ordered,
      lastDiff: { added: diff.added, updated: diff.updated, removed: diff.removed },
    });
  }

  public focusCamera(cameraState: CameraState, annotationId?: string): void {
    if (!isValidCameraState(cameraState)) return; // #14: never forward NaN/Infinity to the camera
    if (this.cameraDriver) {
      this.cameraDriver(cameraState, annotationId);
    } else {
      this.pendingFocus = { cameraState, annotationId };
    }
  }

  public setPlacementMode(enabled: boolean): void {
    if (this.snapshot.placementMode === enabled) return;
    this.publish({ placementMode: enabled });
  }

  // --- Viewport side (called by the three.js canvas) ---

  /** Arrow property so it can be passed unbound to useSyncExternalStore. */
  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): ViewportSnapshot => this.snapshot;

  /** Registers the function that moves the real camera. Applies a focus requested before the model was ready. */
  public attachCameraDriver(driver: CameraDriver): () => void {
    this.cameraDriver = driver;
    if (this.pendingFocus) {
      const { cameraState, annotationId } = this.pendingFocus;
      this.pendingFocus = null;
      driver(cameraState, annotationId);
    }
    return () => {
      if (this.cameraDriver === driver) this.cameraDriver = null;
    };
  }

  /**
   * A focus queued before the camera was ready is only still wanted while its pin exists and is
   * selected. Drop it when the pin was deleted or the selection moved away (review on #35).
   */
  private dropStalePendingFocus(pinsById: ReadonlyMap<string, ViewportPinMarker>): void {
    const id = this.pendingFocus?.annotationId;
    if (id === undefined) return;
    if (pinsById.get(id)?.selected !== true) this.pendingFocus = null;
  }

  /** Returns true when the pick was delivered to the store. */
  public emitSurfacePick(pick: SurfacePick): boolean {
    if (!this.snapshot.placementMode || !validateSurfacePick(pick).valid) return false;
    for (const handler of [...this.pickHandlers]) handler(pick);
    return true;
  }

  public emitPinClick(annotationId: string): void {
    if (!this.pinsById.has(annotationId)) return;
    for (const handler of [...this.pinSelectHandlers]) handler(annotationId);
  }

  private publish(change: Partial<Omit<ViewportSnapshot, 'revision'>>): void {
    this.snapshot = { ...this.snapshot, ...change, revision: this.snapshot.revision + 1 };
    for (const listener of [...this.listeners]) listener();
  }
}
