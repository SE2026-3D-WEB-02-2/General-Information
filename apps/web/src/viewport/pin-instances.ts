import { Color } from 'three';
import type { ViewportPinMarker } from './bridge.ts';
import type { OcclusionResult } from './occlusion-scheduler.ts';
import { samePin } from './pin-diff.ts';
import { OCCLUDED_PIN_OPACITY, PIN_STATUS_COLORS, SELECTED_PIN_SCALE, pinDisplayPosition } from './pin-presentation.ts';

export interface PinLayoutParams {
  /** Distance the marker is lifted off the surface along its normal (issue #13). */
  offset: number;
  /** Marker radius for an unselected pin. */
  size: number;
}

const STATUS_RGB = Object.fromEntries(
  Object.entries(PIN_STATUS_COLORS).map(([status, hex]) => [status, new Color(hex).toArray() as [number, number, number]]),
) as Record<ViewportPinMarker['status'], [number, number, number]>;

/**
 * [B8] Flat per-instance buffers for ONE InstancedMesh holding every pin (one draw call for 500 pins).
 * sync() walks the pin array once and rewrites only the slots whose pin changed, so a realtime
 * update of one pin costs one slot. Colour = status colour (#13), selected = 1.35x (#13),
 * occluded = opacity 0.25 (#13), via the per-instance opacity attribute of pin-material.ts.
 */
export class PinInstanceLayout {
  public matrices = new Float32Array(0);
  public colors = new Float32Array(0);
  public opacities = new Float32Array(0);
  private pins: ViewportPinMarker[] = [];
  private occluded: boolean[] = [];
  private params: PinLayoutParams | null = null;

  public idAt(index: number): string | undefined {
    return this.pins[index]?.id;
  }

  public sync(next: ReadonlyArray<ViewportPinMarker>, params: PinLayoutParams): { count: number; dirtyIndices: number[] } {
    const paramsChanged = !this.params || this.params.offset !== params.offset || this.params.size !== params.size;
    this.params = params;
    this.ensureCapacity(next.length);

    const dirty: number[] = [];
    for (let i = 0; i < next.length; i++) {
      const pin = next[i]!;
      const before = this.pins[i];
      if (paramsChanged || !before || before.id !== pin.id || !samePin(before, pin)) {
        if (before?.id !== pin.id) this.occluded[i] = false;
        this.writeSlot(i, pin);
        dirty.push(i);
      }
    }
    this.pins = [...next];
    this.occluded.length = next.length;
    return { count: next.length, dirtyIndices: dirty };
  }

  /** Records the result of an occlusion check. Returns true when the opacity buffer changed. */
  public setOccluded(index: number, occluded: boolean): boolean {
    if (!this.pins[index] || (this.occluded[index] ?? false) === occluded) return false;
    this.occluded[index] = occluded;
    this.opacities[index] = occluded ? OCCLUDED_PIN_OPACITY : 1;
    return true;
  }

  /**
   * Applies one frame of occlusion results. Every checked pin is applied, not only those whose result
   * changed, so a slot reset by sync() (another pin moved into it) gets its real state back. Returns
   * true when the opacity buffer changed.
   */
  public applyOcclusion(results: ReadonlyArray<OcclusionResult>): boolean {
    let changed = false;
    for (const { index, occluded } of results) changed = this.setOccluded(index, occluded) || changed;
    return changed;
  }

  private ensureCapacity(count: number): void {
    if (this.opacities.length >= count) return;
    const capacity = Math.max(count, this.opacities.length * 2, 64);
    const matrices = new Float32Array(capacity * 16);
    matrices.set(this.matrices);
    const colors = new Float32Array(capacity * 3);
    colors.set(this.colors);
    const opacities = new Float32Array(capacity);
    opacities.set(this.opacities);
    this.matrices = matrices;
    this.colors = colors;
    this.opacities = opacities;
  }

  private writeSlot(i: number, pin: ViewportPinMarker): void {
    const { offset, size } = this.params!;
    const [x, y, z] = pinDisplayPosition(pin, offset);
    const s = size * (pin.selected ? SELECTED_PIN_SCALE : 1);
    this.matrices.set([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1], i * 16);
    this.colors.set(STATUS_RGB[pin.status], i * 3);
    this.opacities[i] = this.occluded[i] ? OCCLUDED_PIN_OPACITY : 1;
  }
}
