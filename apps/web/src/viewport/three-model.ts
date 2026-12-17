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
 *
 * Meshes whose vertices are moved at draw time keep three.js's own raycast:
 * - InstancedMesh (glTF EXT_mesh_gpu_instancing): acceleratedRaycast ignores the per-instance
 *   matrices and would hit the source geometry instead of the instances (review on #44).
 * - SkinnedMesh / BatchedMesh: a BVH of the bind-pose geometry does not match what is drawn.
 *
 * Objects without a surface are still drawn but never hit: three.js counts a line or point as hit when
 * the ray passes within 1 world unit of it, so CAD edge lines would hide every pin near them and take
 * the click meant for the face behind them. A mesh without vertices is skipped (MeshBVH would throw).
 */
export function prepareModelForRaycast(root: Object3D): void {
  root.traverse((object) => {
    const lineLike = object as Object3D & { isLine?: boolean; isPoints?: boolean };
    if (lineLike.isLine || lineLike.isPoints) {
      object.raycast = () => {};
      return;
    }
    const mesh = object as Mesh & { isInstancedMesh?: boolean; isSkinnedMesh?: boolean; isBatchedMesh?: boolean };
    if (!mesh.isMesh || !mesh.geometry?.getAttribute('position')?.count) return;
    if (mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.isBatchedMesh) return;
    const geometry = mesh.geometry as BufferGeometry & { boundsTree?: MeshBVH };
    if (!geometry.boundsTree) geometry.boundsTree = new MeshBVH(geometry, { indirect: true });
    mesh.raycast = acceleratedRaycast;
  });
}
