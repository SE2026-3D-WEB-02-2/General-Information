import { Box3, type BufferGeometry, type Mesh, type Object3D } from 'three';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import type { BoundsLike } from './camera-framing.ts';

/**
 * World-space bounds of a loaded model. Box3.setFromObject only reads vertices;
 * the geometry is never re-centred (no geometry.center()) and no node transform is changed,
 * so annotation positions stay identical to the original file.
 */
export function boundsFromObject(root: Object3D): BoundsLike {
  root.updateWorldMatrix(true, true);
  const box = new Box3().setFromObject(root, true);
  return { min: box.min.toArray(), max: box.max.toArray() };
}

/**
 * Builds a BVH per mesh so raycasts (placement picks, occlusion checks) stay fast on large models.
 * `indirect: true` keeps the original index buffer order; vertex positions are never touched.
 */
export function prepareModelForRaycast(root: Object3D): void {
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const geometry = mesh.geometry as BufferGeometry & { boundsTree?: MeshBVH };
    if (!geometry.boundsTree) geometry.boundsTree = new MeshBVH(geometry, { indirect: true });
    mesh.raycast = acceleratedRaycast;
  });
}
