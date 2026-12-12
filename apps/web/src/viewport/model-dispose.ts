import type { BufferGeometry, Material, Object3D, Texture } from 'three';

/**
 * Issue #15 requirement 3: frees the GPU memory of a model (geometry, material and texture),
 * each exactly once even when meshes share them, and detaches the model from its parent.
 */
export function disposeModel(root: Object3D): { geometries: number; materials: number; textures: number } {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();

  root.traverse((object) => {
    const mesh = object as Object3D & { geometry?: BufferGeometry; material?: Material | Material[] };
    if (mesh.geometry) geometries.add(mesh.geometry);
    const list = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of list) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if ((value as Texture | null)?.isTexture) textures.add(value as Texture);
    }
  }

  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  for (const texture of textures) texture.dispose();
  root.removeFromParent();
  return { geometries: geometries.size, materials: materials.size, textures: textures.size };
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
