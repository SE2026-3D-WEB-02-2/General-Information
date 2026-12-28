import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Vector3 } from 'three';
import { computeCameraFraming, viewportAspect } from '../src/viewport/camera-framing.ts';
import { boundsFromObject } from '../src/viewport/three-model.ts';

type Vec3 = [number, number, number];

function corners(min: Vec3, max: Vec3): Vec3[] {
  const out: Vec3[] = [];
  for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) out.push([x, y, z]);
  return out;
}

/** Projects every bounding-box corner through a real three.js camera and checks it is inside the view frustum. */
function assertBoxVisible(min: Vec3, max: Vec3, aspect: number) {
  const framing = computeCameraFraming({ min, max }, { fovDeg: 50, aspect });
  const camera = new PerspectiveCamera(50, aspect, framing.near, framing.far);
  camera.position.set(...framing.position);
  camera.lookAt(new Vector3(...framing.target));
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  for (const c of corners(min, max)) {
    const ndc = new Vector3(...c).project(camera);
    assert.ok(Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1, `corner ${c} outside x/y: ${ndc.x}, ${ndc.y}`);
    assert.ok(ndc.z >= -1 && ndc.z <= 1, `corner ${c} clipped by near/far: z=${ndc.z}`);
  }
  return framing;
}

describe('[B1] computeCameraFraming(boundingBox)', () => {
  it('B1-1 frames a 0.01 m model: whole box visible, near < minDistance', () => {
    const f = assertBoxVisible([-0.005, -0.005, -0.005], [0.005, 0.005, 0.005], 16 / 9);
    assert.deepEqual(f.target, [0, 0, 0]);
    assert.ok(f.near > 0 && f.near < f.minDistance, `near ${f.near} minDistance ${f.minDistance}`);
    assert.ok(f.distance < 0.1, `distance ${f.distance} should be centimetre scale`);
  });

  it('B1-2 frames a 1000 m model with the same depth ratio as the small one', () => {
    const big = assertBoxVisible([-500, -500, -500], [500, 500, 500], 16 / 9);
    const small = computeCameraFraming({ min: [-0.005, -0.005, -0.005], max: [0.005, 0.005, 0.005] }, { fovDeg: 50, aspect: 16 / 9 });
    assert.ok(big.distance > 1000);
    assert.ok(Math.abs(big.far / big.near - small.far / small.near) < 1e-6, 'far/near ratio must be scale-invariant');
    assert.ok(big.maxDistance < big.far, 'controls must not dolly beyond the far plane');
  });

  it('B1-7 frames a 1 m model (issue #11 mid-size case) with the same depth ratio as 0.01 m and 1000 m', () => {
    const mid = assertBoxVisible([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], 16 / 9);
    const small = computeCameraFraming({ min: [-0.005, -0.005, -0.005], max: [0.005, 0.005, 0.005] }, { fovDeg: 50, aspect: 16 / 9 });
    assert.deepEqual(mid.target, [0, 0, 0]);
    assert.ok(mid.distance > 1 && mid.distance < 10, `distance ${mid.distance} should be metre scale`);
    assert.ok(Math.abs(mid.far / mid.near - small.far / small.near) < 1e-6, 'far/near ratio must be scale-invariant');
  });

  it('B1-8 issue #11 formulas with literal values: radius = half diagonal (min 0.001), near = max(r/1000, 0.001), far = max(r*100, 100)', () => {
    // Expected numbers are written out from the issue text, not derived from the implementation.
    const cases: Array<{ size: number; radius: number; near: number; far: number }> = [
      { size: 0.01, radius: 0.008660254, near: 0.001, far: 100 },
      { size: 1, radius: 0.866025404, near: 0.001, far: 100 },
      { size: 1000, radius: 866.025404, near: 0.866025404, far: 86602.5404 },
    ];
    for (const c of cases) {
      const h = c.size / 2;
      const f = computeCameraFraming({ min: [-h, -h, -h], max: [h, h, h] }, { fovDeg: 50, aspect: 16 / 9 });
      assert.ok(Math.abs(f.radius - c.radius) <= c.radius * 1e-6, `${c.size} m radius ${f.radius}`);
      assert.ok(Math.abs(f.near - c.near) <= c.near * 1e-6, `${c.size} m near ${f.near}`);
      assert.ok(Math.abs(f.far - c.far) <= c.far * 1e-6, `${c.size} m far ${f.far}`);
      assert.ok(f.minDistance > f.near, `${c.size} m: zooming fully in must not cross the near plane`);
    }
    const point = computeCameraFraming({ min: [1, 2, 3], max: [1, 2, 3] });
    assert.equal(point.radius, 0.001);
    assert.equal(point.near, 0.001);
    assert.equal(point.far, 100);
  });

  it('B1-9 returns the issue #11 field names: center and defaultCameraState { position, target }', () => {
    const f = computeCameraFraming({ min: [480, -230, 10], max: [520, -170, 50] });
    assert.deepEqual(f.center, [500, -200, 30]);
    assert.deepEqual(f.defaultCameraState.target, [500, -200, 30]);
    assert.deepEqual(f.defaultCameraState.position, f.position);
  });

  it('B1-3 frames an off-centre model around its own centre, also in a portrait viewport', () => {
    const min: Vec3 = [480, -230, 10];
    const max: Vec3 = [520, -170, 50];
    const f = assertBoxVisible(min, max, 0.5);
    assert.deepEqual(f.target, [500, -200, 30]);
  });

  it('B1-4 rejects an empty bounding box instead of producing NaN camera values', () => {
    assert.throws(() => computeCameraFraming({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }), /EMPTY_BOUNDING_BOX/);
  });

  it('B1-5 does not mutate the input box', () => {
    const box = { min: [1, 2, 3] as Vec3, max: [4, 5, 6] as Vec3 };
    computeCameraFraming(box);
    assert.deepEqual(box, { min: [1, 2, 3], max: [4, 5, 6] });
  });

  it('B1-10 a viewport without an area has no aspect to frame with; any real size frames to finite values', () => {
    for (const size of [{ width: 0, height: 600 }, { width: 800, height: 0 }, { width: 0, height: 0 }]) {
      assert.equal(viewportAspect(size), null, JSON.stringify(size));
    }
    assert.equal(viewportAspect({ width: 800, height: 400 }), 2);
    const aspect = viewportAspect({ width: 1, height: 600 })!;
    const framing = computeCameraFraming({ min: [0, 0, 0], max: [1, 1, 1] }, { aspect });
    for (const value of [...framing.position, framing.distance, framing.maxDistance]) assert.ok(Number.isFinite(value));
  });

  it('B1-11 the scene frames only with a real size, once per model, and takes focus requests only after that', () => {
    const source = fs.readFileSync(new URL('../src/viewport/ModelViewport.tsx', import.meta.url), 'utf8');
    assert.match(source, /if \(aspect === null\) return;\s*if \(framedFor\.current\?\.model === model && framedFor\.current\.controls === controls\) return;/);
    assert.match(source, /\[model, controls, aspect === null\]/);
    assert.match(source, /if \(!framed\) return;\s*return bridge\.attachCameraDriver\(/);
  });

  it('B1-6 boundsFromObject keeps original mesh vertices and node transforms untouched', () => {
    const geometry = new BoxGeometry(2, 1, 1);
    geometry.translate(10, 0, 0); // asset authored off-centre
    const before = Array.from(geometry.getAttribute('position').array);
    const root = new Group();
    const mesh = new Mesh(geometry, new MeshBasicMaterial());
    mesh.position.set(0, 3, 0);
    root.add(mesh);

    const bounds = boundsFromObject(root);

    assert.deepEqual(Array.from(geometry.getAttribute('position').array), before, 'vertex buffer changed');
    assert.deepEqual(mesh.position.toArray(), [0, 3, 0]);
    assert.deepEqual(root.position.toArray(), [0, 0, 0]);
    assert.deepEqual(bounds.min, [9, 2.5, -0.5]);
    assert.deepEqual(bounds.max, [11, 3.5, 0.5]);
  });
});
