import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoxGeometry, BufferGeometry, Color, Group, InstancedMesh, LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Points, PointsMaterial, Raycaster, ShaderLib, SphereGeometry, Vector3 } from 'three';
import type { ViewportPinMarker } from '@spriter/shared';
import { OCCLUSION_CHECKS_PER_FRAME, OcclusionScheduler } from '../src/viewport/occlusion-scheduler.ts';
import { createPinMaterial, patchPinShader, PIN_OPACITY_ATTRIBUTE } from '../src/viewport/pin-material.ts';
import { PinInstanceLayout } from '../src/viewport/pin-instances.ts';
import { surfacePickFromIntersection } from '../src/viewport/surface-pick.ts';
import { prepareModelForRaycast } from '../src/viewport/three-model.ts';

const pins = (n: number, status: ViewportPinMarker['status'] = 'OPEN'): ViewportPinMarker[] =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i}`, position: [i, 0, 0], normal: [0, 1, 0], status, selected: false }));

const hexAt = (layout: PinInstanceLayout, i: number) => new Color().fromArray(layout.colors, i * 3).getHexString();

describe('[B8] 200-500 pins: one instanced buffer pass and throttled occlusion raycasts (issue #18)', () => {
  it('B8-1 at most 40 occlusion raycasts per frame (issue #18: 25-50), and all 500 pins are re-checked after 13 frames', () => {
    assert.equal(OCCLUSION_CHECKS_PER_FRAME, 40);
    assert.ok(OCCLUSION_CHECKS_PER_FRAME >= 25 && OCCLUSION_CHECKS_PER_FRAME <= 50);
    const scheduler = new OcclusionScheduler(OCCLUSION_CHECKS_PER_FRAME);
    const seen = new Set<number>();
    for (let frame = 1; frame <= 13; frame++) {
      const batch = scheduler.next(500);
      assert.ok(batch.length <= 40, `frame ${frame}: ${batch.length} raycasts`);
      batch.forEach((i) => seen.add(i));
      if (frame === 12) assert.equal(seen.size, 480, 'after 12 frames 20 pins are still unchecked');
    }
    assert.equal(seen.size, 500, 'N = ceil(500 / 40) = 13 frames');
  });

  it('B8-2 the scheduler copes with the pin count shrinking or reaching 0 between frames', () => {
    const scheduler = new OcclusionScheduler(OCCLUSION_CHECKS_PER_FRAME);
    scheduler.next(500);
    scheduler.next(500);
    const batch = scheduler.next(10);
    assert.deepEqual(batch, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(scheduler.next(0), []);
  });

  it('B8-3 computing the buffers for 500 pins takes < 5 ms (issue #18)', () => {
    const list = pins(500).map((p, i) => ({ ...p, status: (['OPEN', 'IN_PROGRESS', 'RESOLVED', 'ARCHIVED'] as const)[i % 4] }));
    for (let w = 0; w < 5; w++) new PinInstanceLayout().sync(list, { offset: 0.01, size: 0.05 }); // warm-up
    const times: number[] = [];
    for (let r = 0; r < 21; r++) {
      const layout = new PinInstanceLayout();
      const start = performance.now();
      layout.sync(list, { offset: 0.01, size: 0.05 });
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const median = times[10]!;
    console.log(`buffer pass for 500 pins: median ${median.toFixed(3)} ms`);
    assert.ok(median < 5, `500 pins took ${median.toFixed(3)} ms`);
  });

  it('B8-4 one pass writes one matrix, colour and opacity per pin; a realtime change rewrites only that slot', () => {
    const layout = new PinInstanceLayout();
    const first = layout.sync(pins(500), { offset: 0.01, size: 0.05 });
    assert.equal(first.count, 500);
    assert.equal(first.dirtyIndices.length, 500);
    assert.equal(layout.matrices.length >= 500 * 16, true);
    assert.equal(layout.colors.length >= 500 * 3, true);
    assert.equal(layout.opacities.length >= 500, true);

    const next = pins(500);
    next[42] = { ...next[42]!, status: 'RESOLVED' };
    const second = layout.sync(next, { offset: 0.01, size: 0.05 });
    assert.deepEqual(second.dirtyIndices, [42]);
    assert.equal(layout.idAt(42), 'p42');
    assert.equal(hexAt(layout, 42), '10b981');
  });

  it('B8-5 instance colours are the issue #13 hex codes; a selected pin keeps its colour', () => {
    const layout = new PinInstanceLayout();
    const list: ViewportPinMarker[] = [
      { ...pins(1)[0]!, id: 'o', status: 'OPEN' },
      { ...pins(1)[0]!, id: 'i', status: 'IN_PROGRESS' },
      { ...pins(1)[0]!, id: 'r', status: 'RESOLVED' },
      { ...pins(1)[0]!, id: 'a', status: 'ARCHIVED' },
      { ...pins(1)[0]!, id: 's', status: 'OPEN', selected: true },
    ];
    layout.sync(list, { offset: 0.01, size: 1 });
    assert.deepEqual([0, 1, 2, 3, 4].map((i) => hexAt(layout, i)), ['ef4444', 'f59e0b', '10b981', '6b7280', 'ef4444']);
  });

  it('B8-6 a selected pin is scaled 1.35x and the display position is P + n * offset', () => {
    const layout = new PinInstanceLayout();
    const list = pins(2);
    list[1] = { ...list[1]!, selected: true };
    layout.sync(list, { offset: 0.5, size: 1 });
    const m = layout.matrices;
    assert.deepEqual([m[0], m[5], m[10]], [1, 1, 1]);
    assert.deepEqual([m[16], m[21], m[26]], [Math.fround(1.35), Math.fround(1.35), Math.fround(1.35)]);
    assert.deepEqual([m[12], m[13], m[14]], [0, 0.5, 0]);
    assert.deepEqual([m[28], m[29], m[30]], [1, 0.5, 0]);
  });

  it('B8-7 an occluded pin gets opacity 0.25 (issue #13), a visible one 1; only real changes are reported', () => {
    const layout = new PinInstanceLayout();
    layout.sync(pins(3), { offset: 0.01, size: 1 });
    assert.deepEqual(Array.from(layout.opacities.subarray(0, 3)), [1, 1, 1]);
    assert.equal(layout.setOccluded(1, true), true);
    assert.equal(layout.setOccluded(1, true), false, 'no change, no buffer upload');
    assert.deepEqual(Array.from(layout.opacities.subarray(0, 3)), [1, 0.25, 1]);
    assert.equal(hexAt(layout, 1), 'ef4444', 'occlusion changes opacity, not colour');
    layout.setOccluded(1, false);
    assert.equal(layout.opacities[1], 1);
  });

  it('B8-8 a slot reused by a different pin starts visible again', () => {
    const layout = new PinInstanceLayout();
    layout.sync(pins(2), { offset: 0.01, size: 1 });
    layout.setOccluded(1, true);
    layout.sync([pins(2)[0]!, { ...pins(3)[2]!, id: 'other' }], { offset: 0.01, size: 1 });
    assert.equal(layout.opacities[1], 1);
  });

  it('B8-9 the pin material draws every pin in one instanced call with a per-instance opacity, on top of the model', () => {
    const material = createPinMaterial();
    assert.equal(material.transparent, true);
    assert.equal(material.depthTest, false);
    assert.equal(material.toneMapped, false);
    const shader = { vertexShader: ShaderLib.basic.vertexShader, fragmentShader: ShaderLib.basic.fragmentShader };
    patchPinShader(shader);
    assert.equal(PIN_OPACITY_ATTRIBUTE, 'instanceOpacity');
    assert.match(shader.vertexShader, /attribute float instanceOpacity;/);
    assert.match(shader.vertexShader, /vInstanceOpacity = instanceOpacity;/);
    assert.match(shader.fragmentShader, /vec4 diffuseColor = vec4\( diffuse, opacity \* vInstanceOpacity \);/);
    assert.throws(() => patchPinShader({ vertexShader: 'void main(){}', fragmentShader: 'void main(){}' }), /shader anchor/);
  });

  it('B8-10 with a BVH, one frame of 40 occlusion raycasts on an 80k-triangle mesh stays under half a 60 Hz frame (8 ms)', () => {
    // CPU evidence only (Node, no GPU). Real FPS is checked in the browser dev page with ?pins=500.
    const root = new Group();
    root.add(new Mesh(new SphereGeometry(5, 200, 200), new MeshBasicMaterial()));
    prepareModelForRaycast(root);
    root.updateMatrixWorld(true);
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
    camera.position.set(30, 20, 30);
    camera.updateMatrixWorld();
    const list = pins(500).map((p, i) => ({ ...p, position: [Math.sin(i) * 5, Math.cos(i) * 5, 0] as [number, number, number] }));
    const scheduler = new OcclusionScheduler(OCCLUSION_CHECKS_PER_FRAME);
    for (let f = 0; f < 20; f++) scheduler.checkBatch(list, root, camera.position, 0.01);
    const start = performance.now();
    const frames = 100;
    for (let f = 0; f < frames; f++) scheduler.checkBatch(list, root, camera.position, 0.01);
    const perFrame = (performance.now() - start) / frames;
    console.log(`occlusion cost per frame: ${perFrame.toFixed(3)} ms (40 raycasts, 80k triangles)`);
    assert.ok(perFrame < 8, `occlusion work per frame ${perFrame.toFixed(2)} ms`);
    assert.ok(scheduler.occluded.some(Boolean) && scheduler.occluded.some((o) => !o), 'back pins occluded, front pins visible');
  });

  it('B8-11 prepareModelForRaycast leaves vertex positions and index order untouched', () => {
    const geometry = new SphereGeometry(1, 16, 16);
    const positions = Array.from(geometry.getAttribute('position').array);
    const index = Array.from(geometry.getIndex()!.array);
    const root = new Group();
    root.add(new Mesh(geometry, new MeshBasicMaterial()));
    prepareModelForRaycast(root);
    assert.deepEqual(Array.from(geometry.getAttribute('position').array), positions);
    assert.deepEqual(Array.from(geometry.getIndex()!.array), index);
  });
  it('B8-13 an InstancedMesh (EXT_mesh_gpu_instancing) keeps per-instance raycasts after prepareModelForRaycast', () => {
    // Review on #44: acceleratedRaycast on an InstancedMesh ignores each instance matrix and
    // reports hits at the source geometry (x = 0) instead of the instances (x = 5, x = 8).
    const instanced = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial(), 2);
    instanced.setMatrixAt(0, new Matrix4().makeTranslation(5, 0, 0));
    instanced.setMatrixAt(1, new Matrix4().makeTranslation(8, 0, 0));
    instanced.instanceMatrix.needsUpdate = true;
    instanced.computeBoundingSphere();
    const root = new Group();
    root.add(instanced);
    root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial())); // plain mesh at x = -10
    root.children[1]!.position.set(-10, 0, 0);
    prepareModelForRaycast(root);
    root.updateMatrixWorld(true);

    const hitsAt = (x: number) =>
      new Raycaster(new Vector3(x, 10, 0), new Vector3(0, -1, 0)).intersectObject(root, true).length > 0;
    assert.equal(hitsAt(5), true, 'instance at x = 5');
    assert.equal(hitsAt(8), true, 'instance at x = 8');
    assert.equal(hitsAt(0), false, 'no hit where the un-instanced source geometry would be');
    assert.equal(hitsAt(-10), true, 'plain mesh still hit (BVH path)');
    const plain = root.children[1] as Mesh & { geometry: { boundsTree?: unknown } };
    assert.ok(plain.geometry.boundsTree, 'plain meshes keep their BVH');
  });

  for (const kind of ['LineSegments', 'Points'] as const) {
    it(`B8-14 ${kind} of the model (CAD edges, point clouds) never occlude a pin or take a surface pick`, () => {
      // three.js hits lines and points within 1 world unit of the ray, far from where they are drawn.
      const root = new Group();
      root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
      const geometry = new BufferGeometry().setFromPoints([new Vector3(0.6, -0.5, 1), new Vector3(0.6, 0.5, 1)]);
      root.add(kind === 'Points' ? new Points(geometry, new PointsMaterial()) : new LineSegments(geometry, new LineBasicMaterial()));
      root.updateMatrixWorld(true);
      prepareModelForRaycast(root);

      const camera = new Vector3(0.1, 0.2, 5);
      const hit = new Raycaster(camera, new Vector3(0, 0, -1)).intersectObject(root, true)[0]!;
      const pick = surfacePickFromIntersection(hit, root, { position: [0.1, 0.2, 5], target: [0, 0, 0] });
      assert.deepEqual(pick?.normal, [0, 0, 1], 'the pick lands on the box face');
      const pin: ViewportPinMarker = { id: 'p', position: [0.1, 0.2, 0.5], normal: [0, 0, 1], status: 'OPEN', selected: false };
      assert.deepEqual(new OcclusionScheduler(1).checkBatch([pin], root, camera, 0.01), [{ index: 0, occluded: false }]);
    });
  }

  it('B8-15 a mesh without vertices does not stop the rest of the model from being prepared', () => {
    const root = new Group();
    root.add(new Mesh(new BufferGeometry(), new MeshBasicMaterial())); // glTF allows a primitive without POSITION
    const emptyPosition = new BufferGeometry().setFromPoints([]);
    root.add(new Mesh(emptyPosition, new MeshBasicMaterial()));
    const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
    root.add(box);
    root.updateMatrixWorld(true);

    prepareModelForRaycast(root);
    const hits = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1)).intersectObject(root, true);
    assert.equal(hits[0]?.object, box);
  });

  it('B8-12 occlusion follows the pin, not its slot: after a realtime delete shifts the list, hidden pins are faded again (0.25) on the next check', () => {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(2, 2, 2), new MeshBasicMaterial()));
    root.updateMatrixWorld(true);
    const camera = new Vector3(0, 0, 10);
    const pin = (id: string, position: [number, number, number]): ViewportPinMarker => ({ id, position, normal: [0, 0, 1], status: 'OPEN', selected: false });
    const front = pin('front', [0, 0, 1]);
    const backA = pin('backA', [0, 0, -1]);
    const backB = pin('backB', [0.2, 0, -1]);
    const params = { offset: 0.01, size: 0.05 };
    const layout = new PinInstanceLayout();
    const scheduler = new OcclusionScheduler(OCCLUSION_CHECKS_PER_FRAME);

    layout.sync([front, backA, backB], params);
    layout.applyOcclusion(scheduler.checkBatch([front, backA, backB], root, camera, params.offset));
    assert.deepEqual(Array.from(layout.opacities.subarray(0, 3)), [1, 0.25, 0.25]);

    // 'front' is deleted: backA moves to slot 0, backB to slot 1, both slots are reset to visible.
    layout.sync([backA, backB], params);
    assert.equal(layout.applyOcclusion(scheduler.checkBatch([backA, backB], root, camera, params.offset)), true);
    assert.deepEqual(Array.from(layout.opacities.subarray(0, 2)), [0.25, 0.25]);
  });
});
