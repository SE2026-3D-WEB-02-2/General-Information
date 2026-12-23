import { type Object3D, Raycaster, Vector3 } from 'three';
import type { ViewportPinMarker } from './bridge.ts';
import { isPinOccluded, pinDisplayPosition } from './pin-presentation.ts';

export interface OcclusionResult {
  index: number;
  occluded: boolean;
}

/** Issue #18: at most 25-50 occlusion raycasts per frame instead of one per pin; we use 40. */
export const OCCLUSION_CHECKS_PER_FRAME = 40;

/**
 * Throttles occlusion raycasts: each frame only `budget` pins are re-tested, round-robin,
 * so 500 pins cost the same per frame as 40 (OCCLUSION_CHECKS_PER_FRAME). A pin's faded/visible state is at most
 * ceil(count / budget) frames old.
 */
export class OcclusionScheduler {
  private cursor = 0;
  private readonly raycaster = new Raycaster();
  private readonly origin = new Vector3();
  private readonly toPin = new Vector3();
  /** Last result per slot index (for inspection only; the layout owns the per-pin state). */
  public occluded: boolean[] = [];

  private readonly budget: number;

  public constructor(budget: number) {
    this.budget = Math.max(1, Math.floor(budget));
  }

  public next(count: number): number[] {
    if (count <= 0) {
      this.cursor = 0;
      return [];
    }
    const n = Math.min(this.budget, count);
    const batch: number[] = [];
    for (let i = 0; i < n; i++) batch.push((this.cursor + i) % count);
    this.cursor = (this.cursor + n) % count;
    return batch;
  }

  /**
   * Re-tests the next batch against the model (pins are not raycast targets) and returns the result
   * for every pin checked. It does not filter to "changed" results: slots are reused when the pin
   * list changes, so only the caller's per-slot state (PinInstanceLayout) knows what changed.
   * Positions are in the model root's space.
   */
  public checkBatch(
    pins: ReadonlyArray<ViewportPinMarker>,
    modelRoot: Object3D,
    cameraWorldPosition: Vector3,
    surfaceOffset: number,
  ): OcclusionResult[] {
    this.occluded.length = pins.length;
    const results: OcclusionResult[] = [];
    this.origin.copy(cameraWorldPosition);
    for (const i of this.next(pins.length)) {
      const pin = pins[i]!;
      this.toPin.fromArray(pinDisplayPosition(pin, surfaceOffset)).applyMatrix4(modelRoot.matrixWorld).sub(this.origin);
      const distance = this.toPin.length();
      this.raycaster.set(this.origin, this.toPin.normalize());
      this.raycaster.far = distance;
      (this.raycaster as Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
      const hit = this.raycaster.intersectObject(modelRoot, true)[0];
      const occluded = isPinOccluded(hit?.distance, distance, surfaceOffset * 2);
      results.push({ index: i, occluded });
      this.occluded[i] = occluded;
    }
    return results;
  }
}
