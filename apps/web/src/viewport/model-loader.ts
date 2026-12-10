import type { Group } from 'three';
import { loadGltfModel } from './gltf-loader.ts';
import { disposeModel } from './model-dispose.ts';
import { classifyLoadError, type ModelLoadEvent } from './model-load-state.ts';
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
  dispatch({ type: 'LOADED', loadId, boundingBox: boundsFromObject(scene) });
  return scene;
}
