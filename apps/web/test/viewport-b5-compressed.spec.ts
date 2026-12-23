import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import type { Mesh } from 'three';
import { createGltfLoader } from '../src/viewport/gltf-loader.ts';

// Compressed fixtures are produced by the developer with glTF-Transform (see
// apps/web/src/viewport/dev/fixtures/README.md). Until they exist these tests are skipped,
// so a skip here means "Draco/Meshopt decoding NOT verified yet", never "passed".
const fixtures = new URL('../src/viewport/dev/fixtures/', import.meta.url);
const source = fs.readFileSync(new URL('../src/viewport/assets/demo-model.glb', import.meta.url));
const meshopt = new URL('demo-model.meshopt.glb', fixtures);
const draco = new URL('demo-model.draco.glb', fixtures);

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

// glTF-Transform may move a mesh onto a new unnamed child node; GLTFLoader then names that
// mesh `<name>_1` to keep names unique (seen with `Body_Tower` -> `Body_Tower_1`). The suffix
// says nothing about the geometry, so it is dropped before comparing.
function meshKey(name: string): string {
  return name.replace(/_\d+$/, '');
}

async function meshStats(bytes: Buffer) {
  const gltf = await createGltfLoader().parseAsync(toArrayBuffer(bytes), '');
  const stats: Record<string, number> = {};
  gltf.scene.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh) stats[meshKey(mesh.name)] = mesh.geometry.getAttribute('position').count;
  });
  return { stats, extensionsUsed: (gltf.parser.json.extensionsUsed ?? []) as string[] };
}

describe('[B5] Decoding compressed .glb fixtures', () => {
  it(
    'B5-C1 Meshopt fixture decodes to the same meshes as the uncompressed source',
    { skip: fs.existsSync(meshopt) ? false : 'fixture missing: run the glTF-Transform meshopt command in fixtures/README.md' },
    async () => {
      const original = await meshStats(source);
      const compressed = await meshStats(fs.readFileSync(meshopt));
      assert.ok(compressed.extensionsUsed.includes('EXT_meshopt_compression'), `extensionsUsed: ${compressed.extensionsUsed}`);
      assert.deepEqual(compressed.stats, original.stats, 'same meshes with the same vertex counts');
    },
  );

  it(
    'B5-C2 Draco fixture is marked KHR_draco_mesh_compression (decode itself needs a browser Worker)',
    { skip: fs.existsSync(draco) ? false : 'fixture missing: run the glTF-Transform draco command in fixtures/README.md' },
    () => {
      const bytes = fs.readFileSync(draco);
      const jsonLength = bytes.readUInt32LE(12);
      const json = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString('utf8')) as { extensionsUsed?: string[] };
      assert.ok(json.extensionsUsed?.includes('KHR_draco_mesh_compression'));
      // Draco decoding runs in a Web Worker: verify it in the browser with
      // /src/viewport/dev/index.html?model=/src/viewport/dev/fixtures/demo-model.draco.glb
    },
  );
});
