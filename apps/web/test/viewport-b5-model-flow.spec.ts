import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { Bone, BoxGeometry, Group, InstancedMesh, Mesh, MeshStandardMaterial, Skeleton, SkinnedMesh, Texture } from 'three';
import { disposeModel, ModelHolder } from '../src/viewport/model-dispose.ts';
import type { ModelLoadEvent } from '../src/viewport/model-load-state.ts';
import { computeCameraFraming } from '../src/viewport/camera-framing.ts';
import { isUsableBounds, loadModelWithState } from '../src/viewport/model-loader.ts';
import { boundsFromObject } from '../src/viewport/three-model.ts';

const demoGlb = new Uint8Array(fs.readFileSync(new URL('../src/viewport/assets/demo-model.glb', import.meta.url)));
const URL_A = 'https://minio.local/models/demo-model.glb?X-Amz-Expires=900';

function fetchReturning(bytes: Uint8Array, status = 200, chunk = 1000): typeof fetch {
  return (async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunk) controller.enqueue(bytes.slice(i, i + chunk));
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
}

/** Minimal valid GLB (JSON chunk only) whose scene has no mesh, e.g. an empty export. */
function emptySceneGlb(): Uint8Array {
  return jsonGlb({ asset: { version: '2.0' }, scenes: [{ nodes: [0] }], scene: 0, nodes: [{ name: 'EmptyRoot' }] });
}

/** GLB container around a JSON chunk only. */
function jsonGlb(gltf: object): Uint8Array {
  const json = JSON.stringify(gltf);
  const jsonBytes = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4, ' '));
  const out = new Uint8Array(12 + 8 + jsonBytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true);
  view.setUint32(8, out.length, true);
  view.setUint32(12, jsonBytes.length, true);
  view.setUint32(16, 0x4e4f534a, true); // 'JSON'
  out.set(jsonBytes, 20);
  return out;
}

async function load(fetchImpl: typeof fetch, signal?: AbortSignal) {
  const events: ModelLoadEvent[] = [];
  const scene = await loadModelWithState(URL_A, 7, (e) => events.push(e), { fetchImpl, signal });
  return { scene, events };
}

describe('[B5] loadModelWithState: real GLTFLoader path drives the state machine (issue #15)', () => {
  it('B5-F1 START -> PROGRESS (rising to 100) -> LOADED with the model bounding box', async () => {
    const { scene, events } = await load(fetchReturning(demoGlb));
    assert.deepEqual(events[0], { type: 'START', loadId: 7, url: URL_A });
    const progress = events.filter((e) => e.type === 'PROGRESS');
    assert.ok(progress.length > 1, 'several progress events');
    assert.deepEqual(progress.at(-1), { type: 'PROGRESS', loadId: 7, loadedBytes: demoGlb.length, totalBytes: demoGlb.length });
    const last = events.at(-1);
    assert.ok(scene);
    assert.deepEqual(last, { type: 'LOADED', loadId: 7, boundingBox: boundsFromObject(scene) });
  });

  it('B5-F2 a presigned URL answering 403 ends in FAILED URL_EXPIRED', async () => {
    const body = new TextEncoder().encode('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>');
    const { scene, events } = await load(fetchReturning(body, 403));
    assert.equal(scene, null);
    assert.deepEqual(events.map((e) => e.type), ['START', 'FAILED']);
    assert.equal(events[1]?.type === 'FAILED' && events[1].reasonCode, 'URL_EXPIRED');
  });

  it('B5-F3 a truncated file ends in FAILED CORRUPT_GLB', async () => {
    const { scene, events } = await load(fetchReturning(demoGlb.slice(0, 200)));
    assert.equal(scene, null);
    const last = events.at(-1);
    assert.equal(last?.type === 'FAILED' && last.reasonCode, 'CORRUPT_GLB');
  });

  it('B5-F4 a fetch that cannot reach the server ends in FAILED NETWORK_ERROR', async () => {
    const offline = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const { events } = await load(offline);
    assert.deepEqual(events.map((e) => e.type), ['START', 'FAILED']);
    assert.equal(events[1]?.type === 'FAILED' && events[1].reasonCode, 'NETWORK_ERROR');
  });

  it('B5-F6 a file whose scene has no mesh (infinite bounds) ends in FAILED CORRUPT_GLB, never LOADED', async () => {
    const { scene, events } = await load(fetchReturning(emptySceneGlb()));
    assert.equal(scene, null);
    assert.ok(!events.some((e) => e.type === 'LOADED'), 'no LOADED: B1 framing would throw EMPTY_BOUNDING_BOX');
    const last = events.at(-1);
    assert.equal(last?.type === 'FAILED' && last.reasonCode, 'CORRUPT_GLB');
  });

  it('B5-F7 isUsableBounds accepts exactly the boxes B1 can frame', () => {
    const I = Number.POSITIVE_INFINITY;
    const cases: Array<{ min: [number, number, number]; max: [number, number, number] }> = [
      { min: [-1, 0, -2], max: [1, 3, 2] },
      { min: [0, 0, 0], max: [0, 0, 0] },
      { min: [I, I, I], max: [-I, -I, -I] },
      { min: [0, Number.NaN, 0], max: [1, 1, 1] },
      { min: [0, 0, 2], max: [1, 1, 1] },
      { min: [0, 0, 0], max: [1, I, 1] },
    ];
    for (const box of cases) {
      let framable = true;
      try {
        computeCameraFraming(box);
      } catch {
        framable = false;
      }
      assert.equal(isUsableBounds(box), framable, JSON.stringify(box));
    }
    assert.deepEqual(cases.map(isUsableBounds), [true, true, false, false, false, false]);
  });

  it('B5-F8 a file without any scene (valid glTF) ends in FAILED CORRUPT_GLB instead of loading forever', async () => {
    const { scene, events } = await load(fetchReturning(jsonGlb({ asset: { version: '2.0' } })));
    assert.equal(scene, null);
    const last = events.at(-1);
    assert.equal(last?.type === 'FAILED' && last.reasonCode, 'CORRUPT_GLB');
  });

  it('B5-F9 a TypeError thrown while parsing is a bad file (CORRUPT_GLB), not a network error', async () => {
    // The mesh points at an accessor that does not exist: GLTFLoader throws a TypeError.
    const broken = jsonGlb({
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 5 } }] }],
    });
    const { scene, events } = await load(fetchReturning(broken));
    assert.equal(scene, null);
    const last = events.at(-1);
    assert.equal(last?.type === 'FAILED' && last.reasonCode, 'CORRUPT_GLB');
  });

  it('B5-F5 an aborted load (model changed or unmounted) reports no FAILED and returns no scene', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborting = (async (_url: unknown, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return new Response(demoGlb);
    }) as typeof fetch;
    const { scene, events } = await load(aborting, controller.signal);
    assert.equal(scene, null);
    assert.deepEqual(events.map((e) => e.type), ['START']);
  });
});

function countingDispose<T extends { dispose(): void }>(target: T, counts: Map<T, number>): T {
  const original = target.dispose.bind(target);
  target.dispose = () => {
    counts.set(target, (counts.get(target) ?? 0) + 1);
    original();
  };
  return target;
}

describe('[B5] GPU memory: dispose the old model (issue #15 requirement 3)', () => {
  it('B5-D1 disposeModel frees every geometry, material and texture exactly once, shared ones included', () => {
    const counts = new Map<{ dispose(): void }, number>();
    const geometry = countingDispose(new BoxGeometry(), counts);
    const map = countingDispose(new Texture(), counts);
    const normalMap = countingDispose(new Texture(), counts);
    const matA = countingDispose(new MeshStandardMaterial({ map, normalMap }), counts);
    const matB = countingDispose(new MeshStandardMaterial({ map }), counts);
    const root = new Group();
    root.add(new Mesh(geometry, matA)); // geometry and texture shared between meshes
    const child = new Mesh(geometry, [matA, matB]);
    root.children[0]!.add(child);

    const freed = disposeModel(root);
    assert.deepEqual(freed, { geometries: 1, materials: 2, textures: 2, imageBitmaps: 0 });
    assert.deepEqual([...counts.values()], [1, 1, 1, 1, 1]);
    assert.equal(counts.size, 5);
  });

  it('B5-D4 disposeModel closes each ImageBitmap of the model exactly once, shared ones included', () => {
    // GLTFLoader decodes textures to ImageBitmap in browsers; texture.dispose() leaves the bitmap open.
    const closed: string[] = [];
    const bitmap = (name: string) => ({ width: 4, height: 4, close: () => closed.push(name) });
    const shared = bitmap('shared');
    const own = bitmap('own');
    const plainImage = { width: 4, height: 4 }; // HTMLImageElement-like: nothing to close
    const map = new Texture(shared as unknown as ImageBitmap);
    const emissiveMap = new Texture(shared as unknown as ImageBitmap); // second texture, same bitmap
    const normalMap = new Texture(own as unknown as ImageBitmap);
    const roughnessMap = new Texture(plainImage as unknown as HTMLImageElement);
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map, emissiveMap, normalMap, roughnessMap })));

    const freed = disposeModel(root);
    assert.equal(freed.textures, 4);
    assert.equal(freed.imageBitmaps, 2);
    assert.deepEqual(closed.sort(), ['own', 'shared']);
  });

  it('B5-D5 disposeModel frees the per-instance buffers and the bone texture, a shared skeleton once', () => {
    let instancedDisposed = 0;
    const instanced = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2);
    instanced.addEventListener('dispose', () => { instancedDisposed += 1; });
    const skeleton = new Skeleton([new Bone()]);
    skeleton.computeBoneTexture();
    let boneTextureDisposed = 0;
    skeleton.boneTexture!.addEventListener('dispose', () => { boneTextureDisposed += 1; });
    const root = new Group();
    root.add(instanced);
    for (let i = 0; i < 2; i += 1) {
      const skinned = new SkinnedMesh(new BoxGeometry(), new MeshStandardMaterial());
      skinned.bind(skeleton);
      root.add(skinned);
    }

    disposeModel(root);
    assert.equal(instancedDisposed, 1);
    assert.equal(boneTextureDisposed, 1);
  });

  it('B5-D2 a loaded .glb is disposed through the same path', async () => {
    const { scene } = await load(fetchReturning(demoGlb));
    assert.ok(scene);
    const freed = disposeModel(scene);
    assert.equal(freed.geometries, 3, 'Base_Plinth, Body_Tower, Roof_Wing');
    assert.ok(freed.materials >= 1);
  });

  it('B5-D3 ModelHolder disposes the previous model when a new one replaces it, and on clear (unmount)', () => {
    const disposed: string[] = [];
    const model = (name: string) => {
      const g = new Group();
      const geometry = new BoxGeometry();
      geometry.dispose = () => disposed.push(name);
      g.add(new Mesh(geometry, new MeshStandardMaterial()));
      return g;
    };
    const holder = new ModelHolder();
    const a = model('a');
    holder.set(a);
    assert.deepEqual(disposed, []);
    holder.set(a); // same model again: nothing freed
    assert.deepEqual(disposed, []);
    holder.set(model('b'));
    assert.deepEqual(disposed, ['a']);
    holder.clear();
    assert.deepEqual(disposed, ['a', 'b']);
    assert.equal(holder.current, null);
  });
});
