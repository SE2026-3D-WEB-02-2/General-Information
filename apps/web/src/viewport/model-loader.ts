import type { Group } from 'three';
import { loadGltfModel } from './gltf-loader.ts';
import { disposeModel } from './model-dispose.ts';
import { classifyLoadError, type ModelLoadEvent } from './model-load-state.ts';
import type { BoundsLike } from './camera-framing.ts';
import { boundsFromObject } from './three-model.ts';

export interface LoadModelOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Downloads and decodes one model, reporting every step to the ModelLoadState reducer:
 * START, PROGRESS (bytes), then LOADED (with the bounding box used by B1 framing) or FAILED.
 * Returns the scene, or null when the load failed or was aborted (a newer model or unmount);
 * an aborted load reports nothing more, so it cannot overwrite the state of the newer load.
 */
export async function loadModelWithState(
  url: string,
  loadId: number,
  dispatch: (event: ModelLoadEvent) => void,
  options: LoadModelOptions = {},
): Promise<Group | null> {
  dispatch({ type: 'START', loadId, url });
  let scene: Group;
  try {
    scene = await loadGltfModel(url, {
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      onProgress: (loadedBytes, totalBytes) => dispatch({ type: 'PROGRESS', loadId, loadedBytes, totalBytes }),
    });
  } catch (failure) {
    if (options.signal?.aborted) return null;
    dispatch({ type: 'FAILED', loadId, ...classifyLoadError(failure) });
    return null;
  }
  if (options.signal?.aborted) {
    disposeModel(scene);
    return null;
  }
  const boundingBox = boundsFromObject(scene);
  if (!isUsableBounds(boundingBox)) {
    // A scene without any mesh (e.g. an empty export) has min = +Infinity, max = -Infinity:
    // B1 framing would throw EMPTY_BOUNDING_BOX, so the file is reported as unusable instead.
    disposeModel(scene);
    dispatch({ type: 'FAILED', loadId, reasonCode: 'CORRUPT_GLB', message: 'File model không có hình nào để hiển thị (bounding box rỗng).' });
    return null;
  }
  dispatch({ type: 'LOADED', loadId, boundingBox });
  return scene;
}

/** True when every coordinate is finite and min <= max on each axis (a box B1 can frame). */
export function isUsableBounds(bounds: BoundsLike): boolean {
  for (let axis = 0; axis < 3; axis += 1) {
    const min = bounds.min[axis];
    const max = bounds.max[axis];
    if (!Number.isFinite(min) || !Number.isFinite(max) || min! > max!) return false;
  }
  return true;
}
