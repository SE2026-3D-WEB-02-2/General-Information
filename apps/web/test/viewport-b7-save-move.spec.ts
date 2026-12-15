import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot } from '@spriter/shared';
import { createPinMoveSaver, savePinMove, type PinMovePatchResult } from '../src/viewport/pin-move-save.ts';

const snap = (over: Partial<AnnotationDomainSnapshot> = {}): AnnotationDomainSnapshot => ({
  id: 'a1',
  modelId: 'm1',
  authorId: 'u1',
  status: 'OPEN',
  version: 7,
  position: [0, 0, 0],
  normal: [0, 1, 0],
  cameraState: { position: [3, 2, 4], target: [0, 0, 0] },
  meshName: 'Base',
  comments: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
} as AnnotationDomainSnapshot);

function harness(result: PinMovePatchResult, annotations = [snap()]) {
  const calls: Array<{ id: string; payload: unknown }> = [];
  const applied: AnnotationDomainSnapshot[] = [];
  const deps = {
    api: { patchAnnotation: async (id: string, payload: unknown) => { calls.push({ id, payload }); return result; } },
    store: { getAnnotations: () => annotations, upsertSnapshot: (s: AnnotationDomainSnapshot) => { applied.push(s); return true; } },
  };
  return { deps, calls, applied };
}

const move = { annotationId: 'a1', position: [2, 0, 0] as [number, number, number], normal: [0, 1, 0] as [number, number, number] };

describe('[B7] Saving a dragged pin: PATCH with expectedVersion, server stays the source of truth (contract §PATCH)', () => {
  it('B7-S1 sends exactly { expectedVersion: current version, position, normal } and applies the saved snapshot', async () => {
    const saved = snap({ version: 8, position: [2, 0, 0] });
    const h = harness({ ok: true, data: saved });
    assert.equal(await savePinMove(h.deps, move), null);
    assert.deepEqual(h.calls, [{ id: 'a1', payload: { expectedVersion: 7, position: [2, 0, 0], normal: [0, 1, 0] } }]);
    assert.deepEqual(h.applied, [saved]);
  });

  it('B7-S2 409 CONCURRENCY_CONFLICT: applies the server snapshot and says the pin changed meanwhile', async () => {
    const server = snap({ version: 9, status: 'RESOLVED' });
    const h = harness({ ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: server });
    assert.equal(await savePinMove(h.deps, move), 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.');
    assert.deepEqual(h.applied, [server]);
  });

  it('B7-S3 422 from the server: nothing applied, the lock reason is shown', async () => {
    const h = harness({ ok: false, statusCode: 422, errorCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
    assert.equal(await savePinMove(h.deps, move), 'Pin đã RESOLVED nên vị trí bị khóa.');
    assert.deepEqual(h.applied, []);
    // Only a 409 replaces local state with the server snapshot; a 422 never does.
    const h2 = harness({ ok: false, statusCode: 422, errorCode: 'SPATIAL_LOCKED_WHEN_RESOLVED', serverSnapshot: snap({ version: 9 }) });
    assert.equal(await savePinMove(h2.deps, move), 'Pin đã RESOLVED nên vị trí bị khóa.');
    assert.deepEqual(h2.applied, []);
  });

  it('B7-S4 422 with another code: generic message, nothing applied', async () => {
    const h = harness({ ok: false, statusCode: 422, errorCode: 'INVALID_UNIT_NORMAL_VECTOR' });
    assert.equal(await savePinMove(h.deps, move), 'Không lưu được vị trí mới (INVALID_UNIT_NORMAL_VECTOR).');
    assert.deepEqual(h.applied, []);
  });

  it('B7-S5 an annotation no longer in the store: no request is sent', async () => {
    const h = harness({ ok: true, data: snap() }, []);
    assert.equal(await savePinMove(h.deps, move), 'Không tìm thấy annotation để lưu vị trí.');
    assert.deepEqual(h.calls, []);
  });

  it('B7-S6 a network error is reported, not thrown', async () => {
    const h = harness({ ok: true, data: snap() });
    h.deps.api.patchAnnotation = async () => { throw new TypeError('Failed to fetch'); };
    assert.equal(await savePinMove(h.deps, move), 'Không lưu được vị trí mới: Failed to fetch');
  });

  it('B7-S7 (review #46) a realtime save by someone else between drag start and release ends in 409: their position is kept and the user is told', async () => {
    // A starts dragging at v1; B saves [10, 0.4, -7] as v2 and A's store receives it; A releases at [12, 0.4, -7].
    const annotations = [snap({ version: 1, position: [0, 0.4, -7] })];
    const theirs = snap({ version: 2, position: [10, 0.4, -7] });
    const calls: Array<{ expectedVersion: number }> = [];
    const applied: AnnotationDomainSnapshot[] = [];
    const server = { version: 1 };
    const saver = createPinMoveSaver({
      api: {
        patchAnnotation: async (_id, payload) => {
          calls.push({ expectedVersion: payload.expectedVersion });
          // Real API rule: OCC on expectedVersion.
          if (payload.expectedVersion !== server.version) {
            return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: theirs };
          }
          return { ok: true, data: snap({ version: server.version + 1, position: payload.position }) };
        },
      },
      store: {
        getAnnotations: () => annotations,
        upsertSnapshot: (s) => {
          applied.push(s);
          annotations[0] = s;
          return true;
        },
      },
    });

    saver.beginDrag('a1'); // drag starts on v1
    server.version = 2; // B saves meanwhile ...
    annotations[0] = theirs; // ... and the realtime update reaches A's store before release
    const message = await saver.save({ annotationId: 'a1', position: [12, 0.4, -7], normal: [0, 1, 0] });

    assert.deepEqual(calls, [{ expectedVersion: 1 }], 'the version the drag was based on, not the latest one');
    assert.equal(message, 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.');
    assert.deepEqual(annotations[0]!.position, [10, 0.4, -7], "B's position is kept");
    assert.deepEqual(applied, [theirs]);
  });

  it('B7-S8 the drag-start version is used once; a later drag starts from the then-current version', async () => {
    const annotations = [snap({ version: 3 })];
    const calls: number[] = [];
    const saver = createPinMoveSaver({
      api: { patchAnnotation: async (_id, p) => { calls.push(p.expectedVersion); return { ok: true, data: snap({ version: p.expectedVersion + 1 }) }; } },
      store: { getAnnotations: () => annotations, upsertSnapshot: (s) => { annotations[0] = s; return true; } },
    });
    saver.beginDrag('a1');
    await saver.save(move);
    saver.beginDrag('a1');
    await saver.save(move);
    await saver.save(move); // no beginDrag (e.g. host without drag-start): falls back to the store version
    assert.deepEqual(calls, [3, 4, 5]);
  });
});
