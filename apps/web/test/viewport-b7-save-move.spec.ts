import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot } from '@spriter/shared';
import { Object3D } from 'three';
import { cameraStateToModel, cameraStateToWorld } from '../src/viewport/surface-pick.ts';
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

  it('B7-S17 409: onConflict gets the server snapshot and the attempted place, after the store was updated', async () => {
    const server = snap({ version: 9, position: [5, 0, 0] });
    const h = harness({ ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: server });
    const conflicts: unknown[] = [];
    const saver = createPinMoveSaver({
      ...h.deps,
      onConflict: (snapshot, attempted) => conflicts.push({ snapshot, attempted, appliedBefore: h.applied.length }),
    });
    saver.beginDrag('a1');
    assert.equal(await saver.save({ ...move, cameraState: { position: [1, 1, 1], target: [0, 0, 0] } }), 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.');
    assert.deepEqual(conflicts, [{ snapshot: server, attempted: { position: [2, 0, 0], normal: [0, 1, 0] }, appliedBefore: 1 }]);
  });

  it('B7-S18 onConflict is not called for a saved move, a 422, a 409 without a snapshot, or a pin that is gone', async () => {
    const onConflict = () => assert.fail('no conflict to show');
    const results: PinMovePatchResult[] = [
      { ok: true, data: snap({ version: 8 }) },
      { ok: false, statusCode: 422, errorCode: 'SPATIAL_LOCKED_WHEN_RESOLVED', serverSnapshot: snap({ version: 9 }) },
      { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT' },
    ];
    for (const result of results) await savePinMove({ ...harness(result).deps, onConflict }, move);

    const annotations = [snap()];
    const gone = harness({ ok: true, data: snap() }, annotations);
    gone.deps.api.patchAnnotation = async () => {
      annotations.length = 0; // deleted while the request was running
      return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: snap({ version: 9 }) };
    };
    assert.equal(await savePinMove({ ...gone.deps, onConflict }, move), null);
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

  /** A server that applies a PATCH only on the matching version, answering when the test lets it. */
  function slowServer() {
    const annotations = [snap({ version: 1 })];
    const server = { current: annotations[0]! };
    const waiting: Array<() => void> = [];
    const sent: number[] = [];
    const saver = createPinMoveSaver({
      api: {
        patchAnnotation: async (_id, p) => {
          sent.push(p.expectedVersion);
          await new Promise<void>((resolve) => waiting.push(resolve));
          if (p.expectedVersion !== server.current.version) {
            return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: server.current };
          }
          server.current = snap({ version: server.current.version + 1, position: p.position, normal: p.normal });
          return { ok: true, data: server.current };
        },
      },
      store: {
        getAnnotations: () => annotations,
        upsertSnapshot: (s) => {
          const i = annotations.findIndex((a) => a.id === s.id);
          if (i < 0) annotations.push(s);
          else if (s.version > annotations[i]!.version) annotations[i] = s;
          return true;
        },
      },
    });
    const answer = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      waiting.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    };
    return { annotations, server, saver, sent, answer };
  }
  const moveTo = (x: number) => ({ annotationId: 'a1', position: [x, 0, 0] as [number, number, number], normal: [0, 1, 0] as [number, number, number] });

  for (const releasedBeforeAnswer of [true, false]) {
    it(`B7-S9 dragging the same pin again while my first save is in flight is not a conflict with myself (second release ${releasedBeforeAnswer ? 'before' : 'after'} the answer)`, async () => {
      const h = slowServer();
      h.saver.beginDrag('a1');
      const first = h.saver.save(moveTo(1));
      h.saver.beginDrag('a1'); // the store still holds v1
      let second: Promise<string | null>;
      if (releasedBeforeAnswer) {
        second = h.saver.save(moveTo(2));
        await h.answer();
      } else {
        await h.answer();
        second = h.saver.save(moveTo(2));
      }
      await h.answer();
      assert.deepEqual([await first, await second], [null, null]);
      assert.deepEqual(h.sent, [1, 2]);
      assert.deepEqual(h.annotations[0]!.position, [2, 0, 0]);
    });
  }

  it("B7-S10 someone else's save after my first one still ends the second drag in 409", async () => {
    const h = slowServer();
    h.saver.beginDrag('a1');
    const first = h.saver.save(moveTo(1));
    h.saver.beginDrag('a1');
    await h.answer();
    await first;
    h.server.current = snap({ version: 3, position: [10, 0, 0] }); // B saves on top of my v2
    const second = h.saver.save(moveTo(2));
    await h.answer();
    assert.equal(await second, 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.');
    assert.deepEqual(h.annotations[0]!.position, [10, 0, 0]);
  });

  for (const conflict of [false, true]) {
    it(`B7-S11 a pin that left the store during the save (deleted, logout, other model) is not brought back by the ${conflict ? '409' : '200'} answer`, async () => {
      const h = slowServer();
      h.saver.beginDrag('a1');
      if (conflict) h.server.current = snap({ version: 5 });
      const saving = h.saver.save(moveTo(1));
      h.annotations.length = 0;
      await h.answer();
      assert.equal(await saving, null);
      assert.deepEqual(h.annotations, []);
    });
  }

  it('B7-S12 (#50) four quick drags of one pin, all started before the first answer: versions chain, no conflict with myself', async () => {
    const h = slowServer();
    const saves: Array<Promise<string | null>> = [];
    for (const x of [1, 2, 3, 4]) {
      h.saver.beginDrag('a1'); // the store still holds v1
      saves.push(h.saver.save(moveTo(x)));
    }
    for (let i = 0; i < 4; i++) await h.answer();
    assert.deepEqual(await Promise.all(saves), [null, null, null, null]);
    assert.deepEqual(h.sent, [1, 2, 3, 4]);
    assert.deepEqual(h.annotations[0]!.position, [4, 0, 0]);
  });

  it("B7-S13 (#50) someone else's save in the middle of the chain is not overwritten by any of my queued drags", async () => {
    const h = slowServer();
    const saves: Array<Promise<string | null>> = [];
    for (const x of [1, 2, 3]) {
      h.saver.beginDrag('a1');
      saves.push(h.saver.save(moveTo(x)));
    }
    await h.answer();
    h.server.current = snap({ version: 3, position: [10, 0, 0] }); // B saves on top of my v2
    await h.answer();
    await h.answer();
    const conflict = 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.';
    assert.deepEqual(await Promise.all(saves), [null, conflict, conflict]);
    assert.deepEqual(h.server.current.position, [10, 0, 0]);
    assert.deepEqual(h.annotations[0]!.position, [10, 0, 0]);
    // The next drag starts from their version and is saved.
    h.saver.beginDrag('a1');
    const next = h.saver.save(moveTo(5));
    await h.answer();
    assert.equal(await next, null);
    assert.deepEqual(h.annotations[0]!.position, [5, 0, 0]);
  });

  it('B7-S14 (#50) versions of an earlier session of the pin (store reset, version counts from 1 again) are not followed', async () => {
    const h = slowServer();
    h.saver.beginDrag('a1');
    const first = h.saver.save(moveTo(1));
    await h.answer();
    await first;
    h.server.current = snap({ version: 1 });
    h.annotations[0] = h.server.current;
    h.saver.beginDrag('a1');
    const second = h.saver.save(moveTo(2));
    await h.answer();
    assert.equal(await second, null);
    assert.deepEqual(h.sent, [1, 1]);
  });

  it('B7-S15 (#50) the view the pin was dropped from is saved with it, so selecting the pin later shows it', async () => {
    const cameraState = { position: [0, 2, -6] as [number, number, number], target: [0, 0, 0] as [number, number, number] };
    const h = harness({ ok: true, data: snap({ version: 8 }) });
    const saver = createPinMoveSaver(h.deps);
    saver.beginDrag('a1');
    await saver.save({ ...move, cameraState });
    assert.deepEqual(h.calls[0]!.payload, { expectedVersion: 7, position: [2, 0, 0], normal: [0, 1, 0], cameraState });
  });

  it('B7-S16 (#50) cameraStateToModel is the inverse of cameraStateToWorld on a moved, rotated and scaled model', () => {
    const root = new Object3D();
    root.position.set(5, -1, 2);
    root.rotation.set(0.3, 1.1, -0.4);
    root.scale.setScalar(0.5);
    const world = { position: [3, 2, 4] as [number, number, number], target: [1, 0, -1] as [number, number, number] };
    const local = cameraStateToModel(world, root);
    assert.ok(Math.abs(local.position[0] - 3) > 0.1, 'really converted');
    const back = cameraStateToWorld(local, root);
    for (const key of ['position', 'target'] as const) back[key].forEach((v, i) => assert.ok(Math.abs(v - world[key][i]!) < 1e-9));
  });
});
