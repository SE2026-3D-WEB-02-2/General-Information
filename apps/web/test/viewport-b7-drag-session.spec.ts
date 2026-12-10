import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ViewportPinMarker } from '@spriter/shared';
import { describeDragEnd, PinDragSession } from '../src/viewport/pin-drag-session.ts';

const pin = (status: ViewportPinMarker['status']): ViewportPinMarker => ({
  id: 'p1',
  position: [0, 0, 0],
  normal: [0, 1, 0],
  status,
  selected: true,
});

describe('[B7] Dragging a pin on the canvas goes through evaluateAnnotationMutation (issue #17)', () => {
  it('B7-1 RESOLVED: blocked with SPATIAL_LOCKED_WHEN_RESOLVED, cursor not-allowed, the pin keeps its old position', () => {
    const session = new PinDragSession(pin('RESOLVED'));
    const step = session.move({ position: [1, 0, 0], normal: [0, 1, 0] });
    assert.equal(step.allowed, false);
    assert.equal(step.cursor, 'not-allowed');
    assert.equal(step.reasonCode, 'SPATIAL_LOCKED_WHEN_RESOLVED');
    assert.deepEqual(session.preview(), { position: [0, 0, 0], normal: [0, 1, 0] });
  });

  it('B7-2 ARCHIVED: blocked with ANNOTATION_ARCHIVED_IMMUTABLE, cursor not-allowed, the pin keeps its old position', () => {
    const session = new PinDragSession(pin('ARCHIVED'));
    const step = session.move({ position: [1, 0, 0], normal: [0, 1, 0] });
    assert.deepEqual([step.allowed, step.cursor, step.reasonCode], [false, 'not-allowed', 'ANNOTATION_ARCHIVED_IMMUTABLE']);
    assert.deepEqual(session.preview().position, [0, 0, 0]);
  });

  it('B7-3 OPEN and IN_PROGRESS: the new position is allowed; release proposes it and the preview snaps back until the server confirms', () => {
    for (const status of ['OPEN', 'IN_PROGRESS'] as const) {
      const session = new PinDragSession(pin(status));
      const step = session.move({ position: [2, 0, 0], normal: [0, 1, 0] });
      assert.equal(step.allowed, true, status);
      assert.equal(step.cursor, 'grab');
      assert.deepEqual(session.preview().position, [2, 0, 0]);
      assert.deepEqual(session.release(), { outcome: 'MOVED', position: [2, 0, 0], normal: [0, 1, 0] });
      assert.deepEqual(session.preview().position, [0, 0, 0]);
    }
  });

  it('B7-4 a blocked drag ends as BLOCKED with its reason code', () => {
    const session = new PinDragSession(pin('RESOLVED'));
    session.move({ position: [1, 0, 0], normal: [0, 1, 0] });
    assert.deepEqual(session.release(), { outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
  });

  it('B7-5 a click without moving, or a move back to the same anchor, is NO_MOVE (nothing to save)', () => {
    assert.deepEqual(new PinDragSession(pin('OPEN')).release(), { outcome: 'NO_MOVE' });
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [0, 0, 0], normal: [0, 1, 0] });
    assert.deepEqual(session.release(), { outcome: 'NO_MOVE' });
  });

  it('B7-6 if someone resolves the pin during the drag (realtime), the drag ends BLOCKED and the pin snaps back', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] });
    const step = session.revalidate(pin('RESOLVED'));
    assert.equal(step.cursor, 'not-allowed');
    assert.deepEqual(session.preview().position, [0, 0, 0]);
    assert.deepEqual(session.release(), { outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
  });

  it('B7-7 a non-unit normal is rejected by the shared policy, not by viewport code', () => {
    const step = new PinDragSession(pin('OPEN')).move({ position: [2, 0, 0], normal: [0, 2, 0] });
    assert.equal(step.allowed, false);
    assert.equal(step.reasonCode, 'INVALID_UNIT_NORMAL_VECTOR');
    assert.equal(step.cursor, 'not-allowed');
  });

  it('B7-8 the message after a drag names the lock reason, and says when a move could not be saved', () => {
    assert.equal(describeDragEnd({ outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' }, true), 'Pin đã RESOLVED nên vị trí bị khóa.');
    assert.equal(describeDragEnd({ outcome: 'BLOCKED', reasonCode: 'ANNOTATION_ARCHIVED_IMMUTABLE' }, true), 'Pin đã lưu trữ (ARCHIVED), không thể di chuyển.');
    assert.equal(describeDragEnd({ outcome: 'BLOCKED', reasonCode: 'INVALID_UNIT_NORMAL_VECTOR' }, true), 'Không di chuyển được pin tới vị trí này.');
    assert.equal(describeDragEnd({ outcome: 'MOVED', position: [1, 0, 0], normal: [0, 1, 0] }, false), 'Chưa lưu vị trí mới: trang này chưa nối việc lưu vị trí pin.');
    assert.equal(describeDragEnd({ outcome: 'MOVED', position: [1, 0, 0], normal: [0, 1, 0] }, true), null);
    assert.equal(describeDragEnd({ outcome: 'NO_MOVE' }, true), null);
  });
});
