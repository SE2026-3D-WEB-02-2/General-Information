import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot } from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import { FakeViewportBridge } from '../src/viewport/FakeViewportBridge.ts';

const snapshot = (id: string, version = 1): AnnotationDomainSnapshot => ({
  id,
  modelId: 'model-1',
  authorId: 'user-1',
  status: 'OPEN',
  version,
  position: [1, 2, 3],
  normal: [0, 1, 0],
  cameraState: { position: [5, 5, 5], target: [1, 2, 3] },
  comments: [],
  updatedAt: '2026-11-17T00:00:00.000Z',
});

function storeWithConflictOn(id: string) {
  const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
  store.upsertMany([snapshot('a'), snapshot('b')]);
  store.recordConflict({ annotationId: id, attemptedPatch: { position: [9, 9, 9] }, serverSnapshot: snapshot(id, 2) });
  return store;
}

describe('AnnotationWorkspaceStore: a conflict does not outlive its annotation', () => {
  it('STORE-1 removing the annotation clears its conflict, so accepting it cannot bring the annotation back', () => {
    const store = storeWithConflictOn('a');
    let conflictSeenByListener: unknown = 'not notified';
    store.subscribe(() => { conflictSeenByListener = store.getActiveConflict(); });
    store.removeAnnotation('a');
    assert.equal(conflictSeenByListener, null);
    assert.equal(store.acceptServerConflictSnapshot(), null);
    assert.deepEqual(store.getAnnotations().map((a) => a.id), ['b']);
  });

  it('STORE-2 removing another annotation keeps the conflict', () => {
    const store = storeWithConflictOn('a');
    store.removeAnnotation('b');
    assert.equal(store.getActiveConflict()?.annotationId, 'a');
  });
});
