import type { CameraState } from './bridge.ts';

/** The subset of camera-controls' CameraControls used for focusing (mockable in tests). */
export interface LookAtControls {
  setLookAt(
    positionX: number,
    positionY: number,
    positionZ: number,
    targetX: number,
    targetY: number,
    targetZ: number,
    enableTransition?: boolean,
  ): Promise<void> | unknown;
}

/**
 * Smoothly flies the camera to a saved view. `worldState` must already be in world space
 * (annotation cameraState is model-local; convert with cameraStateToWorld first).
 */
export function focusCameraWithControls(controls: LookAtControls, worldState: CameraState): Promise<void> {
  const [cx, cy, cz] = worldState.position;
  const [tx, ty, tz] = worldState.target;
  return Promise.resolve(controls.setLookAt(cx, cy, cz, tx, ty, tz, true)).then(() => undefined);
}
