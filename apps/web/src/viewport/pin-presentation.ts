import type { AnnotationStatus } from '@spriter/shared';
import type { Vec3 } from '@spriter/shared';
import type { ViewportPinMarker } from './bridge.ts';

/** Marker colour per annotation status (display only; transitions live in @spriter/shared). */
export const PIN_STATUS_COLORS: Readonly<Record<AnnotationStatus, string>> = {
  OPEN: '#e5484d',
  IN_PROGRESS: '#f5a524',
  RESOLVED: '#30a46c',
  ARCHIVED: '#8b8d98',
};

export const SELECTED_PIN_COLOR = '#3e63dd';

/** Opacity of a pin hidden behind geometry: still findable, clearly "behind". */
export const OCCLUDED_PIN_OPACITY = 0.25;

const SURFACE_OFFSET_PER_RADIUS = 0.004;
const PIN_SIZE_PER_RADIUS = 0.012;

/** Distance a pin is lifted off the surface, proportional to model size (avoids z-fighting at any scale). */
export function pinSurfaceOffset(modelRadius: number): number {
  return modelRadius * SURFACE_OFFSET_PER_RADIUS;
}

/** Marker radius proportional to model size. */
export function pinMarkerSize(modelRadius: number): number {
  return modelRadius * PIN_SIZE_PER_RADIUS;
}

/**
 * Display position P + n * epsilon. The annotation's stored position is not modified:
 * the offset exists only on screen so the marker does not sink into the mesh.
 */
export function pinDisplayPosition(pin: Pick<ViewportPinMarker, 'position' | 'normal'>, epsilon: number): Vec3 {
  const [px, py, pz] = pin.position;
  const [nx, ny, nz] = pin.normal;
  return [px + nx * epsilon, py + ny * epsilon, pz + nz * epsilon];
}

/**
 * A pin is occluded when a ray from the camera towards it hits geometry clearly before the pin.
 * `tolerance` absorbs the pin's own surface (the pin sits epsilon above it).
 */
export function isPinOccluded(firstHitDistance: number | undefined, pinDistance: number, tolerance: number): boolean {
  return firstHitDistance !== undefined && firstHitDistance < pinDistance - tolerance;
}
