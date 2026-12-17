import type { Group } from 'three';
import { DRACO_GLTF_CONFIG, DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { HttpFailure } from './model-load-state.ts';

let sharedDraco: DRACOLoader | null = null;

/** GLTFLoader with Draco + Meshopt decoders; all loaders share one DRACOLoader (one worker pool). */
export function createGltfLoader(): GLTFLoader {
  // DRACO_GLTF_CONFIG = the glTF-only Draco decoder bundled with three (examples/jsm/libs/draco/gltf,
  // ~190 KB wasm instead of ~285 KB for the full decoder). Paths come from import.meta.url, which Vite
  // rewrites to emitted assets, so decoding works offline without a CDN or a public/ folder.
  sharedDraco ??= new DRACOLoader().setDecoderPath(DRACO_GLTF_CONFIG);
  return new GLTFLoader().setDRACOLoader(sharedDraco).setMeshoptDecoder(MeshoptDecoder);
}

/**
 * Parses the downloaded bytes. Every failure leaves as a plain Error, because classifyLoadError reads a
 * TypeError as "fetch could not reach the server", and GLTFLoader throws TypeErrors for broken files.
 */
async function parseScene(buffer: ArrayBuffer, baseUrl: string): Promise<Group> {
  let scene: Group | undefined;
  try {
    scene = (await createGltfLoader().parseAsync(buffer, baseUrl)).scene;
  } catch (cause) {
    throw new Error(cause instanceof Error ? cause.message : String(cause), { cause });
  }
  // `scenes` is optional in glTF: a file without one parses fine but has nothing to show.
  if (!scene) throw new Error('file không có scene nào');
  return scene;
}

export interface LoadGltfOptions {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Downloads a .glb (e.g. a presigned S3/MinIO GET URL) with byte progress, then parses it with
 * Draco + Meshopt support. HTTP errors are thrown as HttpFailure so the caller can classify them
 * (expired URL, forbidden, not found). The returned scene is used as-is: no re-centring.
 */
export async function loadGltfModel(url: string, options: LoadGltfOptions = {}): Promise<Group> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(url, { signal: options.signal });
  if (!response.ok) {
    const failure: HttpFailure = { status: response.status, body: await response.text().catch(() => '') };
    throw failure;
  }

  const total = Number(response.headers.get('content-length')) || 0;
  let buffer: ArrayBuffer;
  if (response.body && options.onProgress) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      options.onProgress(loaded, total);
    }
    const bytes = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    buffer = bytes.buffer;
  } else {
    buffer = await response.arrayBuffer();
    options.onProgress?.(buffer.byteLength, buffer.byteLength);
  }

  options.signal?.throwIfAborted();
  const baseUrl = url.split('?')[0]!.replace(/[^/]*$/, '');
  return parseScene(buffer, baseUrl);
}
