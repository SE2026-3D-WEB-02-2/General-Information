import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BoxGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  Vector3,
} from 'three';
import { validateSurfacePick, validateUnitNormal } from '@spriter/shared';
import { CLICK_MOVE_TOLERANCE_PX, handlePlacementClick, placementPickFromClick, surfacePickFromIntersection } from '../src/viewport/surface-pick.ts';

type Vec3 = [number, number, number];

function close(actual: Vec3, expected: Vec3, eps = 1e-6) {
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(actual[i]! - expected[i]!) <= eps, `got ${actual} expected ${expected}`);
  }
}

function firstHit(root: Group, origin: Vec3, direction: Vec3) {
  root.updateMatrixWorld(true);
  const ray = new Raycaster(new Vector3(...origin), new Vector3(...direction).normalize());
  const hit = ray.intersectObject(root, true)[0];
  assert.ok(hit, 'ray should hit the model');
  return hit;
}

describe('[B2] Raycast -> SurfacePick in model-local space', () => {
  it('B2-1 converts a hit on a translated/rotated/scaled model back to model-local coordinates', () => {
    // root: placed at x=100, rotated 90° about Y, uniformly scaled x2. Child mesh offset by z=3 inside the model.
    const root = new Group();
    root.position.set(100, 0, 0);
    root.rotation.y = Math.PI / 2;
    root.scale.setScalar(2);
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
    mesh.name = 'Body';
    mesh.position.set(0, 0, 3);
    root.add(mesh);

    // Model-local point (0.5, 0.2, 3) on the +X face maps to world (106, 0.4, -1).
    const hit = firstHit(root, [106, 0.4, -10], [0, 0, 1]);
    close(hit.point.toArray(), [106, 0.4, -1]); // sanity: world hit

    const pick = surfacePickFromIntersection(hit, root, { position: [106, 0.4, -10], target: [106, 0.4, -1] });

    assert.ok(pick);
    close(pick.position, [0.5, 0.2, 3]);
    close(pick.normal, [1, 0, 0]);
    assert.equal(pick.meshName, 'Body');
    assert.deepEqual(validateSurfacePick(pick), { valid: true });
  });

  it('B2-2 uses the normal matrix, so normals stay perpendicular under non-uniform scale', () => {
    const root = new Group();
    const stretched = new Group();
    stretched.scale.set(2, 1, 1);
    const plane = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ side: DoubleSide }));
    plane.rotation.y = Math.PI / 4;
    stretched.add(plane);
    root.add(stretched);

    const expectedNormal: Vec3 = [1 / Math.sqrt(5), 0, 2 / Math.sqrt(5)]; // (0.447, 0, 0.894)
    const hit = firstHit(root, [expectedNormal[0] * 10, 0, expectedNormal[2] * 10], [-expectedNormal[0], 0, -expectedNormal[2]]);
    const pick = surfacePickFromIntersection(hit, root, { position: [4, 0, 9], target: [0, 0, 0] });

    assert.ok(pick);
    close(pick.normal, expectedNormal, 1e-6);
    assert.ok(validateUnitNormal(pick.normal));
    // Surface tangent in model space after the x2 stretch is (sqrt2, 0, -1/sqrt2): normal must be perpendicular to it.
    const tangent: Vec3 = [Math.SQRT2, 0, -Math.SQRT1_2];
    const dot = pick.normal[0] * tangent[0] + pick.normal[2] * tangent[2];
    assert.ok(Math.abs(dot) < 1e-9, `normal not perpendicular to surface: dot=${dot}`);
  });

  it('B2-3 flips the normal toward the viewer when a double-sided face is hit from behind', () => {
    const root = new Group();
    root.add(new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({ side: DoubleSide })));
    const hit = firstHit(root, [0, 0, -5], [0, 0, 1]);
    const pick = surfacePickFromIntersection(hit, root, { position: [0, 0, -5], target: [0, 0, 0] });
    assert.ok(pick);
    close(pick.normal, [0, 0, -1]);
  });

  it('B2-4 stores cameraState in the same model-local space as the pick', () => {
    const root = new Group();
    root.position.set(100, 0, 0);
    root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
    const hit = firstHit(root, [100, 0, 10], [0, 0, -1]);
    const pick = surfacePickFromIntersection(hit, root, { position: [100, 0, 10], target: [100, 0, 0] });
    assert.ok(pick);
    close(pick.position, [0, 0, 0.5]);
    close(pick.cameraState.position, [0, 0, 10]);
    close(pick.cameraState.target, [0, 0, 0]);
  });

  it('B2-5 returns null instead of an invalid pick when the hit has no face (e.g. points/lines)', () => {
    const root = new Group();
    const pick = surfacePickFromIntersection(
      { point: new Vector3(), face: null, object: root, distance: 1 } as never,
      root,
      { position: [0, 0, 1], target: [0, 0, 0] },
    );
    assert.equal(pick, null);
  });
});

describe('[B2] Placement click vs camera drag (issue #12 acceptance criteria)', () => {
  const camera = { position: [0, 0, 5] as Vec3, target: [0, 0, 0] as Vec3 };
  function modelAndHit() {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
    return { root, hit: firstHit(root, [0, 0, 5], [0, 0, -1]) };
  }

  it('B2-6 a click in placement mode on the mesh emits a valid pick', () => {
    const { root, hit } = modelAndHit();
    const pick = placementPickFromClick({ placementMode: true, pointerMovePx: 1, hit, modelRoot: root, camera });
    assert.ok(pick, 'expected a pick');
    assert.equal(validateSurfacePick(pick).valid, true);
  });

  it('B2-7 dragging to orbit the camera (pointer moved beyond tolerance) never emits a pick', () => {
    const { root, hit } = modelAndHit();
    for (const moved of [CLICK_MOVE_TOLERANCE_PX + 1, 40, 300]) {
      assert.equal(placementPickFromClick({ placementMode: true, pointerMovePx: moved, hit, modelRoot: root, camera }), null);
    }
    assert.ok(placementPickFromClick({ placementMode: true, pointerMovePx: CLICK_MOVE_TOLERANCE_PX, hit, modelRoot: root, camera }), 'movement at the tolerance still counts as a click');
  });

  it('B2-10 issue #12 boundary with literal values: 5 px is still a click, 6 px is a drag', () => {
    // Literal numbers on purpose: a test derived from CLICK_MOVE_TOLERANCE_PX stays green when the constant is wrong.
    const { root, hit } = modelAndHit();
    assert.equal(CLICK_MOVE_TOLERANCE_PX, 5, 'issue #12: only movement beyond 5 px counts as a drag');
    assert.ok(placementPickFromClick({ placementMode: true, pointerMovePx: 5, hit, modelRoot: root, camera }), '5 px must still place a pin');
    assert.equal(placementPickFromClick({ placementMode: true, pointerMovePx: 6, hit, modelRoot: root, camera }), null, '6 px is a camera drag');
  });

  it('B2-8 a click into empty space (ray misses the model) emits nothing', () => {
    const root = new Group();
    root.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()));
    root.updateMatrixWorld(true);
    const miss = new Raycaster(new Vector3(0, 10, 5), new Vector3(0, 0, -1)).intersectObject(root, true)[0];
    assert.equal(miss, undefined);
    assert.equal(placementPickFromClick({ placementMode: true, pointerMovePx: 0, hit: miss, modelRoot: root, camera }), null);
  });

  it('B2-11 a click on degenerate geometry tells the user; an orbit drag that ends there stays silent', () => {
    const { root, hit } = modelAndHit();
    const degenerate = { ...hit, face: { ...hit.face!, normal: new Vector3(0, 0, 0) } };
    const run = (over: Partial<Parameters<typeof handlePlacementClick>[0]>, accepted = true) => {
      const calls: string[] = [];
      handlePlacementClick(
        { placementMode: true, pointerMovePx: 0, hit, modelRoot: root, camera, ...over },
        () => { calls.push('pick'); return accepted; },
        () => calls.push('invalid'),
      );
      return calls;
    };
    assert.deepEqual(run({}), ['pick']);
    assert.deepEqual(run({ hit: degenerate, pointerMovePx: 5 }), ['invalid']);
    assert.deepEqual(run({ hit: { ...hit, face: null } }), ['invalid']);
    assert.deepEqual(run({ hit: degenerate, pointerMovePx: 6 }), []);
    assert.deepEqual(run({ pointerMovePx: 6 }), []);
    assert.deepEqual(run({}, false), ['pick', 'invalid'], 'refused by the bridge');
    assert.deepEqual(run({ hit: degenerate, placementMode: false }), []);
  });

  it('B2-9 a click outside placement mode emits nothing', () => {
    const { root, hit } = modelAndHit();
    assert.equal(placementPickFromClick({ placementMode: false, pointerMovePx: 0, hit, modelRoot: root, camera }), null);
  });
});
