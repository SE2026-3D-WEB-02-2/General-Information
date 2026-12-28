import type { Vec3 } from '@spriter/shared';

export interface BoundsLike {
  min: Vec3;
  max: Vec3;
}

export interface CameraFramingOptions {
  /** Vertical field of view in degrees (PerspectiveCamera.fov). */
  fovDeg?: number;
  /** Viewport width / height. */
  aspect?: number;
  /** Direction from target to camera; does not need to be unit length. */
  viewDirection?: Vec3;
  /** Extra margin around the bounding sphere (1 = touching the frustum edge). */
  padding?: number;
}

export interface CameraFraming {
  /** Centre of the bounding box (issue #11 name). Same value as `target`. */
  center: Vec3;
  /** Initial view looking at `center` (issue #11 name). */
  defaultCameraState: { position: Vec3; target: Vec3 };
  target: Vec3;
  position: Vec3;
  distance: number;
  radius: number;
  near: number;
  far: number;
  minDistance: number;
  maxDistance: number;
}

const DEFAULT_VIEW_DIRECTION: Vec3 = [1, 0.75, 1];
// Issue #11: radius >= 0.001, near = max(radius / 1000, 0.001), far = max(radius * 100, 100).
const MIN_RADIUS = 0.001;
const MIN_NEAR = 0.001;
const NEAR_PER_RADIUS = 1 / 1000;
const MIN_FAR = 100;
const FAR_PER_RADIUS = 100;
// Zoom limits (not specified in #11): the camera may not dolly inside the near plane or past the far plane.
const MIN_DISTANCE_PER_RADIUS = 0.05;
const MIN_DISTANCE_PER_NEAR = 2;
const MAX_DISTANCE_PER_FIT = 10;

/** Width / height of the viewport, or null while it has no area (hidden or not laid out yet): nothing can be framed then. */
export function viewportAspect(size: { width: number; height: number }): number | null {
  return size.width > 0 && size.height > 0 ? size.width / size.height : null;
}

/**
 * Computes camera placement and clip planes that fit a model's bounding box in view.
 * Pure function: the camera moves to the model; the model (and its vertices) never moves.
 */
export function computeCameraFraming(box: BoundsLike, options: CameraFramingOptions = {}): CameraFraming {
  const { min, max } = box;
  const values: number[] = [...min, ...max];
  if (values.some((v) => !Number.isFinite(v)) || min.some((v: number, i: number) => v > max[i]!)) {
    throw new Error('EMPTY_BOUNDING_BOX: model has no finite geometry to frame');
  }

  const fovDeg = options.fovDeg ?? 50;
  const aspect = options.aspect ?? 1;
  const padding = options.padding ?? 1.15;

  const target: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const halfDiagonal = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
  const radius = Math.max(halfDiagonal, MIN_RADIUS);

  const vertical = (fovDeg * Math.PI) / 180;
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * aspect);
  const limitingFov = Math.min(vertical, horizontal);
  const distance = (radius / Math.sin(limitingFov / 2)) * padding;

  const dir = options.viewDirection ?? DEFAULT_VIEW_DIRECTION;
  const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
  const position: Vec3 = [
    target[0] + (dir[0] / len) * distance,
    target[1] + (dir[1] / len) * distance,
    target[2] + (dir[2] / len) * distance,
  ];

  const near = Math.max(radius * NEAR_PER_RADIUS, MIN_NEAR);
  const far = Math.max(radius * FAR_PER_RADIUS, MIN_FAR);
  const minDistance = Math.max(radius * MIN_DISTANCE_PER_RADIUS, near * MIN_DISTANCE_PER_NEAR);
  const maxDistance = Math.min(distance * MAX_DISTANCE_PER_FIT, far - radius);
  return {
    center: target,
    defaultCameraState: { position: [...position], target: [...target] },
    target,
    position,
    distance,
    radius,
    near,
    far,
    minDistance,
    maxDistance,
  };
}
