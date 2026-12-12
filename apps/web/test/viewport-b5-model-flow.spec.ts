import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import { disposeModel, ModelHolder } from '../src/viewport/model-dispose.ts';
import type { ModelLoadEvent } from '../src/viewport/model-load-state.ts';
import { loadModelWithState } from '../src/viewport/model-loader.ts';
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
    assert.deepEqual(freed, { geometries: 1, materials: 2, textures: 2 });
    assert.deepEqual([...counts.values()], [1, 1, 1, 1, 1]);
    assert.equal(counts.size, 5);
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
