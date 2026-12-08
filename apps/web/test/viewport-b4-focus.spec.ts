import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot } from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import { focusCameraWithControls } from '../src/viewport/camera-focus.ts';
import { ThreeViewportBridge } from '../src/viewport/ThreeViewportBridge.ts';

class MockCameraControls {
  calls: unknown[][] = [];
  setLookAt(...args: unknown[]) {
    this.calls.push(args);
    return Promise.resolve();
  }
}

const annotation = (id: string): AnnotationDomainSnapshot => ({
  id,
  modelId: 'm1',
  authorId: 'u1',
  status: 'OPEN',
  version: 1,
  position: [1, 1, 1],
  normal: [0, 1, 0],
  cameraState: { position: [4, 5, 6], target: [1, 2, 3] },
  comments: [],
  updatedAt: '2026-11-17T00:00:00.000Z',
});

describe('[B4] focusCamera -> CameraControls.setLookAt(cx, cy, cz, tx, ty, tz, true)', () => {
  it('B4-1 passes exactly the 6 coordinates and enableTransition = true', async () => {
    const controls = new MockCameraControls();
    await focusCameraWithControls(controls, { position: [4, 5, 6], target: [1, 2, 3] });
    assert.deepEqual(controls.calls, [[4, 5, 6, 1, 2, 3, true]]);
  });

  it('B4-2 bridge forwards focusCamera to the attached camera driver', () => {
    const bridge = new ThreeViewportBridge();
    const seen: unknown[] = [];
    bridge.attachCameraDriver((state, id) => seen.push([state, id]));
    bridge.focusCamera({ position: [4, 5, 6], target: [1, 2, 3] }, 'ann-1');
    assert.deepEqual(seen, [[{ position: [4, 5, 6], target: [1, 2, 3] }, 'ann-1']]);
  });

  it('B4-5 issue #14: all 6 values must be finite numbers (validateVec3) before setLookAt is called', async () => {
    const bridge = new ThreeViewportBridge();
    const seen: unknown[] = [];
    bridge.attachCameraDriver((state) => seen.push(state));
    const bad = [
      { position: [Number.NaN, 0, 0], target: [0, 0, 0] },
      { position: [0, 0, 0], target: [0, Infinity, 0] },
      { position: [0, 0], target: [0, 0, 0] },
    ] as unknown as Array<{ position: [number, number, number]; target: [number, number, number] }>;
    for (const state of bad) bridge.focusCamera(state, 'ann-1');
    assert.equal(seen.length, 0, 'invalid camera states never reach the camera driver');

    const controls = new MockCameraControls();
    for (const state of bad) await focusCameraWithControls(controls, state);
    assert.equal(controls.calls.length, 0, 'setLookAt is never called with non-finite values');
  });

  it('B4-3 a focus request made before the model is ready is applied once the driver attaches', () => {
    const bridge = new ThreeViewportBridge();
    bridge.focusCamera({ position: [0, 0, 9], target: [0, 0, 0] }, 'early');
    const seen: unknown[] = [];
    bridge.attachCameraDriver((state, id) => seen.push([state.position, id]));
    assert.deepEqual(seen, [[[0, 0, 9], 'early']]);
    bridge.attachCameraDriver(() => seen.push('again'));
    assert.equal(seen.length, 1, 'pending focus is consumed once');
  });

  it('B4-4 end to end with the real workspace store: sidebar selection flies the camera, pin click does not', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const controls = new MockCameraControls();
    bridge.attachCameraDriver((state) => void focusCameraWithControls(controls, state));
    store.upsertSnapshot(annotation('ann-7'));

    store.selectAnnotation('ann-7', true); // sidebar click
    assert.deepEqual(controls.calls, [[4, 5, 6, 1, 2, 3, true]]);

    bridge.emitPinClick('ann-7'); // canvas pin click -> select without camera flight
    assert.equal(controls.calls.length, 1);
    assert.equal(bridge.getSnapshot().pins[0]?.selected, true);
  });

  it('B4-6 a pending focus is dropped when its pin is deleted before the camera is ready', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    store.upsertSnapshot(annotation('A'));
    store.selectAnnotation('A', true); // sidebar click while the model is still loading
    store.removeAnnotation('A');
    assert.equal(store.getSelectedId(), null);
    assert.equal(bridge.getSnapshot().pins.length, 0);

    const seen: unknown[] = [];
    bridge.attachCameraDriver((state, id) => seen.push([state.position, id]));
    assert.deepEqual(seen, [], 'the driver never receives a focus for a deleted pin');
  });

  it('B4-7 a pending focus is dropped when the selection moves away from its pin', () => {
    for (const changeSelection of [
      (store: AnnotationWorkspaceStore) => store.selectAnnotation(null),
      (store: AnnotationWorkspaceStore) => store.selectAnnotation('B', false), // canvas pin click on B
    ]) {
      const bridge = new ThreeViewportBridge();
      const store = new AnnotationWorkspaceStore(bridge);
      store.upsertSnapshot(annotation('A'));
      store.upsertSnapshot(annotation('B'));
      store.selectAnnotation('A', true);
      changeSelection(store);

      const seen: unknown[] = [];
      bridge.attachCameraDriver((state, id) => seen.push(id));
      assert.deepEqual(seen, []);
    }
  });

  it('B4-8 a pending focus for a pin that stays selected runs exactly once', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    store.upsertSnapshot(annotation('A'));
    store.upsertSnapshot(annotation('B'));
    store.selectAnnotation('A', true);
    store.removeAnnotation('B'); // an unrelated pin changes; A is still selected
    store.upsertSnapshot({ ...annotation('A'), version: 2, status: 'IN_PROGRESS' }); // realtime update of A

    const seen: unknown[] = [];
    bridge.attachCameraDriver((state, id) => seen.push([state.position, id]));
    bridge.attachCameraDriver((state, id) => seen.push([state.position, id]));
    assert.deepEqual(seen, [[[4, 5, 6], 'A']]);
  });
});
