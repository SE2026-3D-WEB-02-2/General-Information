import { validateVec3 } from '@spriter/shared';
import type { CameraState } from './bridge.ts';

/** Issue #14: all 6 camera values must be finite before the camera is moved. */
export function isValidCameraState(state: CameraState): boolean {
  return validateVec3(state?.position) && validateVec3(state?.target);
}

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
  if (!isValidCameraState(worldState)) return Promise.resolve();
  const [cx, cy, cz] = worldState.position;
  const [tx, ty, tz] = worldState.target;
  return Promise.resolve(controls.setLookAt(cx, cy, cz, tx, ty, tz, true)).then(() => undefined);
}
