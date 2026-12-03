import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot, ViewportPinMarker } from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import { diffPins } from '../src/viewport/pin-diff.ts';
import { ThreeViewportBridge } from '../src/viewport/ThreeViewportBridge.ts';

const pin = (id: string, over: Partial<ViewportPinMarker> = {}): ViewportPinMarker => ({
  id,
  position: [0, 0, 0],
  normal: [0, 1, 0],
  status: 'OPEN',
  selected: false,
  ...over,
});

const snapshot = (id: string, version: number, over: Partial<AnnotationDomainSnapshot> = {}): AnnotationDomainSnapshot => ({
  id,
  modelId: 'm1',
  authorId: 'u1',
  status: 'OPEN',
  version,
  position: [0, 0, 0],
  normal: [0, 1, 0],
  cameraState: { position: [5, 5, 5], target: [0, 0, 0] },
  comments: [],
  updatedAt: '2026-11-17T00:00:00.000Z',
  ...over,
});

describe('[B6] Realtime pin updates without camera reset', () => {
  it('B6-1 diffPins reports added / updated / removed and keeps unchanged pins by reference', () => {
    const a = pin('a');
    const b = pin('b');
    const first = diffPins(new Map(), [a, b]);
    assert.deepEqual([first.added, first.updated, first.removed], [['a', 'b'], [], []]);

    // Store sends fresh objects every time; identical content must be treated as unchanged.
    const second = diffPins(first.byId, [pin('a'), pin('b', { status: 'RESOLVED' }), pin('c')]);
    assert.deepEqual([second.added, second.updated, second.removed, second.unchanged], [['c'], ['b'], [], ['a']]);
    assert.equal(second.byId.get('a'), first.byId.get('a'), 'unchanged pin keeps its previous object, so React skips it');
    assert.notEqual(first.byId.get('a'), a, 'added pins are copied, so later caller mutations cannot leak in');

    // Issue #16 lists status, selected, position and normal; each alone must count as an update.
    for (const change of [{ status: 'IN_PROGRESS' }, { selected: true }, { position: [0, 0, 1] }, { normal: [1, 0, 0] }] as const) {
      const before = diffPins(new Map(), [pin('x')]);
      const after = diffPins(before.byId, [pin('x', change as Partial<ViewportPinMarker>)]);
      assert.deepEqual(after.updated, ['x'], `change ${JSON.stringify(change)} must be reported as updated`);
    }

    const third = diffPins(second.byId, [pin('a')]);
    assert.deepEqual(third.removed.sort(), ['b', 'c']);
  });

  it('B6-2 a burst of realtime setPins() never calls the camera driver', () => {
    const bridge = new ThreeViewportBridge();
    let cameraMoves = 0;
    bridge.attachCameraDriver(() => cameraMoves++);
    for (let i = 0; i < 200; i++) {
      bridge.setPins([pin('a', { position: [i, 0, 0] }), pin('b')]);
    }
    assert.equal(cameraMoves, 0);
  });

  it('B6-3 subscribers are not notified when setPins() carries no change', () => {
    const bridge = new ThreeViewportBridge();
    let notifications = 0;
    bridge.subscribe(() => notifications++);
    bridge.setPins([pin('a')]);
    bridge.setPins([pin('a')]);
    bridge.setPins([pin('a')]);
    assert.equal(notifications, 1);
    bridge.setPins([pin('a', { status: 'IN_PROGRESS' })]);
    assert.equal(notifications, 2);
  });

  it('B6-5 subscribe/getSnapshot work when passed unbound, as useSyncExternalStore does', () => {
    const bridge = new ThreeViewportBridge();
    const { subscribe, getSnapshot } = bridge;
    let notified = 0;
    const unsubscribe = subscribe(() => notified++);
    bridge.setPins([pin('a')]);
    assert.equal(notified, 1);
    assert.equal(getSnapshot().pins.length, 1);
    unsubscribe();
  });

  it('B6-4 with the real store: another user\'s realtime update changes one pin, others keep identity', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    let cameraMoves = 0;
    bridge.attachCameraDriver(() => cameraMoves++);
    store.upsertSnapshot(snapshot('a', 1));
    store.upsertSnapshot(snapshot('b', 1));
    const before = bridge.getSnapshot();

    store.handleRealtimeUpdate(1, snapshot('b', 2, { status: 'IN_PROGRESS' }));
    const after = bridge.getSnapshot();

    assert.equal(after.pins.find((p) => p.id === 'a'), before.pins.find((p) => p.id === 'a'));
    assert.equal(after.pins.find((p) => p.id === 'b')?.status, 'IN_PROGRESS');
    assert.deepEqual(after.lastDiff.updated, ['b']);
    assert.equal(cameraMoves, 0);
  });
});
