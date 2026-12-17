import type { BufferGeometry, InstancedMesh, Material, Object3D, Skeleton, SkinnedMesh, Texture } from 'three';

/** Decoded image that keeps memory until closed (ImageBitmap, also VideoFrame). */
interface ClosableImage {
  close(): void;
}

function closableImageOf(texture: Texture): ClosableImage | null {
  const data = (texture.source?.data ?? texture.image) as unknown;
  if (typeof data === 'object' && data !== null && typeof (data as ClosableImage).close === 'function') {
    return data as ClosableImage;
  }
  return null;
}

/**
 * Issue #15 requirement 3: frees the memory of a model (geometry, material, texture, the
 * ImageBitmap behind a texture, per-instance buffers and bone textures), each exactly once even when meshes or textures share them,
 * and detaches the model from its parent. In browsers GLTFLoader decodes textures to
 * ImageBitmap, which texture.dispose() leaves open; only close() frees it.
 */
export function disposeModel(root: Object3D): { geometries: number; materials: number; textures: number; imageBitmaps: number } {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const instancedMeshes = new Set<InstancedMesh>();
  const skeletons = new Set<Skeleton>();

  root.traverse((object) => {
    const mesh = object as Object3D & { geometry?: BufferGeometry; material?: Material | Material[] };
    if (mesh.geometry) geometries.add(mesh.geometry);
    const list = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of list) materials.add(material);
    // Not part of geometry or material: the instance matrix/colour buffers and the skeleton's bone texture.
    if ((object as InstancedMesh).isInstancedMesh) instancedMeshes.add(object as InstancedMesh);
    if ((object as SkinnedMesh).isSkinnedMesh) skeletons.add((object as SkinnedMesh).skeleton);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if ((value as Texture | null)?.isTexture) textures.add(value as Texture);
    }
  }

  const imageBitmaps = new Set<ClosableImage>();
  for (const texture of textures) {
    const image = closableImageOf(texture);
    if (image) imageBitmaps.add(image);
  }

  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
  for (const image of imageBitmaps) image.close();
  for (const mesh of instancedMeshes) mesh.dispose();
  for (const skeleton of skeletons) skeleton?.dispose();
  root.removeFromParent();
  return { geometries: geometries.size, materials: materials.size, textures: textures.size, imageBitmaps: imageBitmaps.size };
}

/** Holds the model on screen: disposes the previous one when a new model replaces it, and on clear (unmount). */
export class ModelHolder {
  public current: Object3D | null = null;

  public set(next: Object3D | null): void {
    if (this.current && this.current !== next) disposeModel(this.current);
    this.current = next;
  }

  public clear(): void {
    this.set(null);
  }
}
