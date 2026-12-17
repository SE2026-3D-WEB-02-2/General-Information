import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  AnnotationDomainSnapshot,
  CameraState,
  SurfacePick,
  ViewportBridge,
  ViewportPinMarker,
} from '@spriter/shared';
import {
  AnnotationWorkspaceStore,
  type ConflictContext,
} from '../src/app/annotation-store.ts';
import { FakeViewportBridge } from '../src/viewport/FakeViewportBridge.ts';
import { ThreeViewportBridge } from '../src/viewport/ThreeViewportBridge.ts';

function makeSnapshot(
  id: string,
  version: number,
  overrides: Partial<AnnotationDomainSnapshot> = {},
): AnnotationDomainSnapshot {
  return {
    id,
    modelId: 'model-1',
    authorId: 'user-1',
    status: 'OPEN',
    version,
    position: [1, 2, 3],
    normal: [0, 1, 0],
    cameraState: {
      position: [5, 5, 5],
      target: [1, 2, 3],
    },
    comments: [
      {
        id: `comment-${id}-v${version}`,
        authorId: 'user-1',
        content: `Initial review comment for ${id} at version ${version}.`,
        createdAt: '2026-11-17T00:00:00.000Z',
      },
    ],
    updatedAt: '2026-11-17T00:00:00.000Z',
    ...overrides,
  };
}

function makeBatch(count: number, prefix = 'ann', version = 1): AnnotationDomainSnapshot[] {
  const batch: AnnotationDomainSnapshot[] = [];
  for (let i = 0; i < count; i += 1) {
    batch.push(
      makeSnapshot(`${prefix}-${i}`, version, {
        position: [i * 0.1, 0, 0],
        cameraState: {
          position: [i * 0.1, 2, 4],
          target: [i * 0.1, 0, 0],
        },
      }),
    );
  }
  return batch;
}

interface CountingBridgeHandle<T extends ViewportBridge> {
  bridge: ViewportBridge;
  delegate: T;
  getSetPinsCallCount: () => number;
  getSetPinsLengths: () => number[];
  resetCounts: () => void;
}

function wrapBridgeWithCounters<T extends ViewportBridge>(delegate: T): CountingBridgeHandle<T> {
  let setPinsCalls = 0;
  const setPinsLengths: number[] = [];

  const bridge: ViewportBridge = {
    onSurfacePicked(handler: (pick: SurfacePick) => void): () => void {
      return delegate.onSurfacePicked(handler);
    },
    onPinSelected(handler: (annotationId: string) => void): () => void {
      return delegate.onPinSelected(handler);
    },
    setPins(pins: ReadonlyArray<ViewportPinMarker>): void {
      setPinsCalls += 1;
      setPinsLengths.push(pins.length);
      delegate.setPins(pins);
    },
    focusCamera(cameraState: CameraState, annotationId?: string): void {
      delegate.focusCamera(cameraState, annotationId);
    },
    setPlacementMode(enabled: boolean): void {
      delegate.setPlacementMode(enabled);
    },
  };

  return {
    bridge,
    delegate,
    getSetPinsCallCount: () => setPinsCalls,
    getSetPinsLengths: () => [...setPinsLengths],
    resetCounts: () => {
      setPinsCalls = 0;
      setPinsLengths.length = 0;
    },
  };
}

describe('AnnotationWorkspaceStore — batch replaceAll() and upsertMany()', () => {
  it('replaceAll() with 500 annotations calls setPins() once and notifies listeners once (counting ViewportBridge)', () => {
    const wrapped = wrapBridgeWithCounters(new FakeViewportBridge());
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    let listenerACalls = 0;
    let listenerBCalls = 0;
    store.subscribe(() => {
      listenerACalls += 1;
    });
    store.subscribe(() => {
      listenerBCalls += 1;
    });

    const batch = makeBatch(500);
    store.replaceAll(batch);

    assert.equal(wrapped.getSetPinsCallCount(), 1);
    assert.deepEqual(wrapped.getSetPinsLengths(), [500]);
    assert.equal(listenerACalls, 1);
    assert.equal(listenerBCalls, 1);
    assert.equal(store.getRevision(), 1);
    assert.equal(store.getAnnotations().length, 500);
    assert.equal(wrapped.delegate.getRenderedPins().length, 500);
  });

  it('replaceAll() with 500 annotations triggers 1 setPins(), 1 bridge publish, 1 store notify, and 0 camera resets on real ThreeViewportBridge', () => {
    const threeBridge = new ThreeViewportBridge();
    const wrapped = wrapBridgeWithCounters(threeBridge);
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    let storeNotifications = 0;
    let bridgeNotifications = 0;
    let cameraMoves = 0;
    store.subscribe(() => {
      storeNotifications += 1;
    });
    threeBridge.subscribe(() => {
      bridgeNotifications += 1;
    });
    threeBridge.attachCameraDriver(() => {
      cameraMoves += 1;
    });

    store.replaceAll(makeBatch(500, 'pin'));

    assert.equal(wrapped.getSetPinsCallCount(), 1);
    assert.deepEqual(wrapped.getSetPinsLengths(), [500]);
    assert.equal(storeNotifications, 1);
    assert.equal(bridgeNotifications, 1);
    assert.equal(threeBridge.getSnapshot().revision, 1);
    assert.equal(threeBridge.getSnapshot().pins.length, 500);
    assert.equal(threeBridge.getSnapshot().lastDiff.added.length, 500);
    assert.equal(cameraMoves, 0);

    // Replacing with a different set of 300 pins also commits in a single bridge + store pass
    store.replaceAll(makeBatch(300, 'reloaded', 2));

    assert.equal(wrapped.getSetPinsCallCount(), 2);
    assert.deepEqual(wrapped.getSetPinsLengths(), [500, 300]);
    assert.equal(storeNotifications, 2);
    assert.equal(bridgeNotifications, 2);
    assert.equal(threeBridge.getSnapshot().revision, 2);
    assert.equal(threeBridge.getSnapshot().pins.length, 300);
    assert.equal(threeBridge.getSnapshot().lastDiff.added.length, 300);
    assert.equal(threeBridge.getSnapshot().lastDiff.removed.length, 500);
    assert.equal(cameraMoves, 0);
  });

  it('replaceAll() performs authoritative reload: overwrites higher local version with lower server version, drops absent items, and resolves duplicate IDs last-wins', () => {
    const wrapped = wrapBridgeWithCounters(new FakeViewportBridge());
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    store.upsertMany([
      makeSnapshot('ann-1', 5, { status: 'RESOLVED' }),
      makeSnapshot('ann-2', 3, { status: 'OPEN' }),
      makeSnapshot('ann-3', 2, { status: 'IN_PROGRESS' }),
    ]);
    wrapped.resetCounts();

    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    // Authoritative reload: ann-1 drops from v5 -> v2, duplicate ann-1 resolves last-entry-wins (v2 IN_PROGRESS),
    // ann-2 & ann-3 are absent (must be dropped), and ann-4 is newly present.
    store.replaceAll([
      makeSnapshot('ann-1', 4, { status: 'OPEN' }),
      makeSnapshot('ann-4', 1, { status: 'OPEN' }),
      makeSnapshot('ann-1', 2, { status: 'IN_PROGRESS' }),
    ]);

    assert.equal(wrapped.getSetPinsCallCount(), 1);
    assert.equal(notifications, 1);

    const annotations = store.getAnnotations();
    assert.deepEqual(
      annotations.map((a) => [a.id, a.version, a.status]),
      [
        ['ann-1', 2, 'IN_PROGRESS'],
        ['ann-4', 1, 'OPEN'],
      ],
    );

    // Replacing with an empty array clears the store with a single sync + notify
    store.replaceAll([]);
    assert.equal(wrapped.getSetPinsCallCount(), 2);
    assert.equal(notifications, 2);
    assert.equal(store.getAnnotations().length, 0);
    assert.equal(wrapped.delegate.getRenderedPins().length, 0);
  });

  it('replaceAll() preserves selectedId when still present and clears it (and stale pending focus) when absent', () => {
    const threeBridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(threeBridge);

    store.upsertMany([makeSnapshot('ann-1', 1), makeSnapshot('ann-2', 1)]);
    // Queue a pending focus before the camera driver attaches
    store.selectAnnotation('ann-2', true);
    assert.equal(store.getSelectedId(), 'ann-2');

    // Keep ann-2 in the replacement set -> selectedId stays 'ann-2' and bridge pin stays selected
    store.replaceAll([
      makeSnapshot('ann-2', 3, { status: 'IN_PROGRESS' }),
      makeSnapshot('ann-3', 1),
    ]);
    assert.equal(store.getSelectedId(), 'ann-2');
    assert.equal(store.getSelectedAnnotation()?.version, 3);
    assert.equal(
      threeBridge.getSnapshot().pins.find((pin) => pin.id === 'ann-2')?.selected,
      true,
    );

    // Drop ann-2 from the replacement set -> selectedId becomes null and queued focus is discarded
    store.replaceAll([makeSnapshot('ann-3', 2)]);
    assert.equal(store.getSelectedId(), null);
    assert.equal(store.getSelectedAnnotation(), undefined);
    assert.equal(
      threeBridge.getSnapshot().pins.every((pin) => !pin.selected),
      true,
    );

    let focusedCalls = 0;
    threeBridge.attachCameraDriver(() => {
      focusedCalls += 1;
    });
    assert.equal(focusedCalls, 0);
  });

  it('replaceAll() clears stale activeConflict when absent, version differs, or modelId differs, and preserves matching conflict', () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const serverV5 = makeSnapshot('ann-1', 5, { modelId: 'model-1', status: 'IN_PROGRESS' });
    const conflict: ConflictContext = {
      annotationId: 'ann-1',
      attemptedPatch: { status: 'RESOLVED' },
      serverSnapshot: serverV5,
    };

    // 1. Reload returns the exact same annotationId, version (5), and modelId ('model-1') -> conflict still valid
    store.replaceAll([makeSnapshot('ann-1', 4, { modelId: 'model-1' })]);
    store.recordConflict(conflict);
    store.replaceAll([makeSnapshot('ann-1', 5, { modelId: 'model-1', status: 'IN_PROGRESS' })]);
    assert.deepEqual(store.getActiveConflict(), conflict);

    // 2. Reload advances version beyond conflict.serverSnapshot (v6 > v5) -> conflict cleared
    store.replaceAll([makeSnapshot('ann-1', 6, { modelId: 'model-1' })]);
    assert.equal(store.getActiveConflict(), null);

    // 3. Authoritative reload replaces with lower version (v2 < v5) -> conflict cleared
    store.recordConflict(conflict);
    store.replaceAll([makeSnapshot('ann-1', 2, { modelId: 'model-1' })]);
    assert.equal(store.getActiveConflict(), null);

    // 4. Model switch replaces with different modelId even at same id/version -> conflict cleared
    store.recordConflict(conflict);
    store.replaceAll([makeSnapshot('ann-1', 5, { modelId: 'model-2' })]);
    assert.equal(store.getActiveConflict(), null);

    // 5. Replacement set no longer includes the conflicted annotationId -> conflict cleared
    store.recordConflict(conflict);
    store.replaceAll([makeSnapshot('ann-other', 1, { modelId: 'model-1' })]);
    assert.equal(store.getActiveConflict(), null);
  });

  it('replaceAll() deep-clones inputs so external mutations cannot corrupt stored snapshots', () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const input = makeSnapshot('ann-clone', 2);
    const list = [input];

    store.replaceAll(list);

    // Mutate input array and nested objects after replaceAll
    input.position[0] = 999;
    input.normal[1] = -1;
    input.cameraState.position[2] = -999;
    input.comments[0]!.content = 'MUTATED EXTERNALLY';
    input.comments.push({
      id: 'injected',
      authorId: 'attacker',
      content: 'Should not appear in store',
      createdAt: '2026-11-18T00:00:00.000Z',
    });
    list.length = 0;

    const stored = store.getAnnotations();
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0]!.position, [1, 2, 3]);
    assert.deepEqual(stored[0]!.normal, [0, 1, 0]);
    assert.deepEqual(stored[0]!.cameraState.position, [5, 5, 5]);
    assert.equal(stored[0]!.comments.length, 1);
    assert.equal(stored[0]!.comments[0]!.content, 'Initial review comment for ann-clone at version 2.');
  });

  it('upsertMany() applies mixed new + newer + stale snapshots in one batch with 1 setPins(), 1 notify(), and exact applied count', () => {
    const wrapped = wrapBridgeWithCounters(new FakeViewportBridge());
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    store.replaceAll([
      makeSnapshot('ann-1', 3, { status: 'OPEN' }),
      makeSnapshot('ann-2', 5, { status: 'OPEN' }),
    ]);
    wrapped.resetCounts();

    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });
    const revisionBefore = store.getRevision();

    const freshInput = makeSnapshot('ann-3', 1, { status: 'OPEN' });
    const applied = store.upsertMany([
      makeSnapshot('ann-1', 2, { status: 'RESOLVED' }), // stale (< 3) -> ignored
      makeSnapshot('ann-1', 3, { status: 'IN_PROGRESS' }), // equal (== 3) -> ignored
      makeSnapshot('ann-2', 6, { status: 'IN_PROGRESS' }), // newer (> 5) -> applied
      freshInput, // new -> applied
      makeSnapshot('ann-dup', 5, { status: 'RESOLVED' }), // new -> applied
      makeSnapshot('ann-dup', 2, { status: 'OPEN' }), // stale vs earlier item in same batch -> ignored
      makeSnapshot('ann-step', 1, { status: 'OPEN' }), // new -> applied
      makeSnapshot('ann-step', 3, { status: 'IN_PROGRESS' }), // newer than earlier item in same batch -> applied
    ]);

    assert.equal(applied, 5);
    assert.equal(wrapped.getSetPinsCallCount(), 1);
    assert.deepEqual(wrapped.getSetPinsLengths(), [5]);
    assert.equal(notifications, 1);
    assert.equal(store.getRevision(), revisionBefore + 1);

    // Mutating caller input after upsertMany must not mutate store state
    freshInput.position[0] = 777;
    freshInput.comments[0]!.content = 'MUTATED';

    const byId = new Map(store.getAnnotations().map((a) => [a.id, a]));
    assert.equal(byId.get('ann-1')?.version, 3);
    assert.equal(byId.get('ann-1')?.status, 'OPEN');
    assert.equal(byId.get('ann-2')?.version, 6);
    assert.equal(byId.get('ann-2')?.status, 'IN_PROGRESS');
    assert.deepEqual(byId.get('ann-3')?.position, [1, 2, 3]);
    assert.equal(byId.get('ann-3')?.comments[0]?.content, 'Initial review comment for ann-3 at version 1.');
    assert.equal(byId.get('ann-dup')?.version, 5);
    assert.equal(byId.get('ann-dup')?.status, 'RESOLVED');
    assert.equal(byId.get('ann-step')?.version, 3);
    assert.equal(byId.get('ann-step')?.status, 'IN_PROGRESS');
  });

  it('upsertMany() is a complete no-op (0 setPins(), 0 notify()) when input is empty or all snapshots are stale', () => {
    const threeBridge = new ThreeViewportBridge();
    const wrapped = wrapBridgeWithCounters(threeBridge);
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    store.replaceAll([
      makeSnapshot('ann-1', 4, { status: 'IN_PROGRESS' }),
      makeSnapshot('ann-2', 2, { status: 'OPEN' }),
    ]);
    wrapped.resetCounts();

    let storeNotifications = 0;
    let bridgeNotifications = 0;
    store.subscribe(() => {
      storeNotifications += 1;
    });
    threeBridge.subscribe(() => {
      bridgeNotifications += 1;
    });

    const storeRevisionBefore = store.getRevision();
    const bridgeRevisionBefore = threeBridge.getSnapshot().revision;

    assert.equal(store.upsertMany([]), 0);
    assert.equal(
      store.upsertMany([
        makeSnapshot('ann-1', 4, { status: 'RESOLVED' }),
        makeSnapshot('ann-1', 1, { status: 'OPEN' }),
        makeSnapshot('ann-2', 2, { status: 'IN_PROGRESS' }),
        makeSnapshot('ann-2', 0, { status: 'OPEN' }),
      ]),
      0,
    );

    assert.equal(wrapped.getSetPinsCallCount(), 0);
    assert.equal(storeNotifications, 0);
    assert.equal(bridgeNotifications, 0);
    assert.equal(store.getRevision(), storeRevisionBefore);
    assert.equal(threeBridge.getSnapshot().revision, bridgeRevisionBefore);
    assert.equal(
      store.getAnnotations().find((a) => a.id === 'ann-1')?.status,
      'IN_PROGRESS',
    );
  });

  it('upsertMany() batches 500 new annotations into 1 setPins() and 1 notification on real ThreeViewportBridge', () => {
    const threeBridge = new ThreeViewportBridge();
    const wrapped = wrapBridgeWithCounters(threeBridge);
    const store = new AnnotationWorkspaceStore(wrapped.bridge);

    let storeNotifications = 0;
    let bridgeNotifications = 0;
    let cameraMoves = 0;
    store.subscribe(() => {
      storeNotifications += 1;
    });
    threeBridge.subscribe(() => {
      bridgeNotifications += 1;
    });
    threeBridge.attachCameraDriver(() => {
      cameraMoves += 1;
    });

    const applied = store.upsertMany(makeBatch(500, 'catchup', 1));

    assert.equal(applied, 500);
    assert.equal(wrapped.getSetPinsCallCount(), 1);
    assert.deepEqual(wrapped.getSetPinsLengths(), [500]);
    assert.equal(storeNotifications, 1);
    assert.equal(bridgeNotifications, 1);
    assert.equal(threeBridge.getSnapshot().pins.length, 500);
    assert.equal(cameraMoves, 0);
  });

  it('replaceAll() clears any uncommitted pendingPick so draft coordinates from a previous model never leak', () => {
    const threeBridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(threeBridge);

    store.replaceAll([makeSnapshot('ann-old', 1, { modelId: 'model-old' })]);

    threeBridge.setPlacementMode(true);
    const accepted = threeBridge.emitSurfacePick({
      position: [12.5, -3.2, 4.1],
      normal: [0, 1, 0],
      cameraState: { position: [15, 5, 10], target: [12.5, -3.2, 4.1] },
      meshName: 'OldModelFlange',
    });
    assert.equal(accepted, true);
    assert.notEqual(store.getPendingPick(), null);

    // Switching to a new model via replaceAll must discard the draft pick from the old model
    store.replaceAll([makeSnapshot('ann-new', 1, { modelId: 'model-new' })]);

    assert.equal(store.getPendingPick(), null);
    assert.deepEqual(
      store.getAnnotations().map((a) => a.id),
      ['ann-new'],
    );
  });

  it('replaceAll() resets needsCatchUpFetch (hasMissedVersionGap) to false after an authoritative reload', () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);

    store.upsertSnapshot(makeSnapshot('ann-gap', 1));

    // Simulate missed packet gap: local v1 receives event with previousVersion=3 -> v4
    const decision = store.handleRealtimeUpdate(3, makeSnapshot('ann-gap', 4));
    assert.equal(decision, 'APPLY_AND_FETCH_GAP');
    assert.equal(store.hasMissedVersionGap(), true);

    // Authoritative server reload via replaceAll satisfies the catch-up and clears the flag
    store.replaceAll([
      makeSnapshot('ann-gap', 4),
      makeSnapshot('ann-missed', 2),
    ]);

    assert.equal(store.hasMissedVersionGap(), false);
    assert.equal(store.getAnnotations().length, 2);
  });
});
