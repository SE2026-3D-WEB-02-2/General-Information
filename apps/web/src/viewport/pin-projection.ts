import { type Camera, type Matrix4, Vector3 } from 'three';
import type { Vec3 } from '@spriter/shared';

/** A pin in container pixels: origin top-left, y down. */
export interface PinScreenPos {
  annotationId: string;
  x: number;
  y: number;
  /** In front of the camera and inside the container (plus a small margin). */
  visible: boolean;
}

/** A pin this far outside the container still counts as visible, so its popover does not flicker at the edge. */
const VISIBLE_MARGIN_PX = 24;

/** Smaller moves are not reported: the host re-renders on every report. */
const MIN_REPORTED_MOVE_PX = 1.5;

const scratch = new Vector3();

/** Projects a model-local point through the model and the camera into container pixels. */
export function projectPinToScreen(
  point: Vec3,
  modelMatrixWorld: Matrix4,
  camera: Camera,
  size: { width: number; height: number },
): Omit<PinScreenPos, 'annotationId'> {
  // The renderer updates these matrices only when it draws, i.e. after the frame callbacks.
  camera.updateMatrixWorld();
  const ndc = scratch.set(...point).applyMatrix4(modelMatrixWorld).project(camera);
  const x = ((ndc.x + 1) / 2) * size.width;
  const y = ((1 - ndc.y) / 2) * size.height;
  // A point behind the camera projects to |z| > 1.
  const visible =
    ndc.z >= -1 && ndc.z <= 1 &&
    x >= -VISIBLE_MARGIN_PX && x <= size.width + VISIBLE_MARGIN_PX &&
    y >= -VISIBLE_MARGIN_PX && y <= size.height + VISIBLE_MARGIN_PX;
  return { x, y, visible };
}

/** Decides which positions are worth telling the host, so an idle or barely moving camera costs no React render. */
export class PinScreenReporter {
  private last: PinScreenPos | null | undefined;

  /** True when `next` must be reported; it is then the position later ones are compared with. */
  public accept(next: PinScreenPos | null): boolean {
    const last = this.last;
    const same =
      last && next
        ? last.annotationId === next.annotationId &&
          last.visible === next.visible &&
          Math.hypot(next.x - last.x, next.y - last.y) < MIN_REPORTED_MOVE_PX
        : last === next;
    if (same) return false;
    this.last = next;
    return true;
  }
}
