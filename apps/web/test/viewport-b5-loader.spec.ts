import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { createGltfLoader, loadGltfModel } from '../src/viewport/gltf-loader.ts';

const demoGlb = fs.readFileSync(new URL('../src/viewport/assets/demo-model.glb', import.meta.url));

/** fetch stand-in that streams `bytes` in chunks, like a presigned GET response. */
function streamingFetch(bytes: Uint8Array, init: { status?: number; contentLength?: boolean; chunk?: number } = {}): typeof fetch {
  return (async () => {
    const chunk = init.chunk ?? 1000;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk));
        controller.close();
      },
    });
    const headers = init.contentLength === false ? {} : { 'content-length': String(bytes.length) };
    return new Response(body, { status: init.status ?? 200, headers });
  }) as typeof fetch;
}

describe('[B5] glTF loader configuration and download path', () => {
  it('B5-L1 every loader has Draco and Meshopt decoders, sharing one DRACOLoader (one worker pool)', () => {
    const a = createGltfLoader();
    const b = createGltfLoader();
    assert.ok(a.dracoLoader instanceof DRACOLoader);
    assert.equal(a.dracoLoader, b.dracoLoader);
    assert.equal(a.meshoptDecoder, MeshoptDecoder);
  });

  it('B5-L2 Draco decoder points at the decoder bundled with three (works offline, no CDN)', () => {
    const paths = (createGltfLoader().dracoLoader as unknown as { decoderPaths: { js: string; wasm: string } }).decoderPaths;
    for (const url of [paths.js, paths.wasm]) {
      assert.ok(url.startsWith('file:'), `expected a local module-relative URL, got ${url}`);
      assert.match(url, /examples\/jsm\/libs\/draco\/gltf\/draco_(wasm_wrapper\.js|decoder\.wasm)$/);
      assert.ok(fs.existsSync(fileURLToPath(url)), `${url} missing on disk`);
    }
  });

  it('B5-L3 Meshopt decoder WebAssembly instantiates', async () => {
    await MeshoptDecoder.ready;
    assert.equal(MeshoptDecoder.supported, true);
  });

  it('B5-L4 loads the demo .glb through a streamed response with byte progress, keeping node transforms', async () => {
    const progress: Array<[number, number]> = [];
    const scene = await loadGltfModel('https://minio.local/m/demo-model.glb?X-Amz-Expires=900', {
      fetchImpl: streamingFetch(new Uint8Array(demoGlb)),
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });
    assert.ok(progress.length > 1, 'several progress events');
    assert.deepEqual(progress.at(-1), [demoGlb.length, demoGlb.length]);
    const root = scene.getObjectByName('DemoModel_Root');
    assert.deepEqual(root?.position.toArray(), [12, 0, -8], 'root translation from the file is preserved');
    const meshes: string[] = [];
    scene.traverse((o) => (o as { isMesh?: boolean }).isMesh && meshes.push(o.name));
    assert.deepEqual(meshes.sort(), ['Base_Plinth', 'Body_Tower', 'Roof_Wing']);
  });

  it('B5-L5 reports unknown size (total 0) when the server sends no Content-Length', async () => {
    const totals = new Set<number>();
    await loadGltfModel('https://cdn.local/demo.glb', {
      fetchImpl: streamingFetch(new Uint8Array(demoGlb), { contentLength: false }),
      onProgress: (_, total) => totals.add(total),
    });
    assert.deepEqual([...totals], [0]);
  });

  it('B5-L6 an HTTP 403 surfaces status and body so the expired-URL path can classify it', async () => {
    const body = new TextEncoder().encode('<Error><Message>Request has expired</Message></Error>');
    await assert.rejects(
      loadGltfModel('https://minio.local/m/a.glb', { fetchImpl: streamingFetch(body, { status: 403 }) }),
      (e: unknown) => (e as { status: number }).status === 403 && /Request has expired/.test((e as { body: string }).body),
    );
  });

  it('B5-L7 a corrupt file fails while parsing, not silently', async () => {
    const corrupt = new Uint8Array(demoGlb.slice(0, 200));
    await assert.rejects(loadGltfModel('https://minio.local/m/bad.glb', { fetchImpl: streamingFetch(corrupt) }));
  });
});
