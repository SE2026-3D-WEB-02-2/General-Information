import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ViewportPinMarker } from '@spriter/shared';
import { attachDragPointerListeners } from '../src/viewport/drag-pointer-listeners.ts';
import { describeDragEnd, PinDragSession } from '../src/viewport/pin-drag-session.ts';

const pin = (status: ViewportPinMarker['status']): ViewportPinMarker => ({
  id: 'p1',
  position: [0, 0, 0],
  normal: [0, 1, 0],
  status,
  selected: true,
});

/**
 * A window that runs capture listeners before bubble listeners, as a browser does for a key pressed
 * somewhere in the page. Node's EventTarget has no DOM tree, so it would run them in registration order.
 */
class FakeWindow extends EventTarget {
  private readonly capturing = new EventTarget();
  public override addEventListener(type: string, listener: EventListener, options?: boolean | AddEventListenerOptions): void {
    const capture = typeof options === 'object' ? options.capture : options;
    if (capture) this.capturing.addEventListener(type, listener);
    else super.addEventListener(type, listener);
  }
  public override removeEventListener(type: string, listener: EventListener, options?: boolean | EventListenerOptions): void {
    const capture = typeof options === 'object' ? options.capture : options;
    if (capture) this.capturing.removeEventListener(type, listener);
    else super.removeEventListener(type, listener);
  }
  public key(type: 'keydown' | 'keyup', key: string, repeat = false): Event {
    const event = Object.assign(new Event(type, { cancelable: true }), { key, repeat });
    let stopped = false;
    event.stopPropagation = event.stopImmediatePropagation = () => { stopped = true; };
    this.capturing.dispatchEvent(event);
    if (!stopped) super.dispatchEvent(event);
    return event;
  }
}

/** One drag plus a workspace shortcut handler that was on the window first, like CollaborationWorkspace. */
function dragWithWorkspaceShortcuts() {
  const element = new EventTarget();
  const win = new FakeWindow();
  const calls: string[] = [];
  win.addEventListener('keydown', (e) => calls.push(`workspace:${(e as KeyboardEvent).key}`));
  const detach = attachDragPointerListeners(element, win, {
    onMove: () => calls.push('move'),
    onUp: () => calls.push('up'),
    onCancel: () => calls.push('cancel'),
  }, 1);
  return { element, win, calls, detach };
}

/** Pointer travel of a real drag (well past the 5 px click tolerance). */
const DRAG_PX = 20;

describe('[B7] Dragging a pin on the canvas goes through evaluateAnnotationMutation (issue #17)', () => {
  it('B7-1 RESOLVED: blocked with SPATIAL_LOCKED_WHEN_RESOLVED, cursor not-allowed, the pin keeps its old position', () => {
    const session = new PinDragSession(pin('RESOLVED'));
    const step = session.move({ position: [1, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.equal(step.allowed, false);
    assert.equal(step.cursor, 'not-allowed');
    assert.equal(step.reasonCode, 'SPATIAL_LOCKED_WHEN_RESOLVED');
    assert.deepEqual(session.preview(), { position: [0, 0, 0], normal: [0, 1, 0] });
  });

  it('B7-2 ARCHIVED: blocked with ANNOTATION_ARCHIVED_IMMUTABLE, cursor not-allowed, the pin keeps its old position', () => {
    const session = new PinDragSession(pin('ARCHIVED'));
    const step = session.move({ position: [1, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.deepEqual([step.allowed, step.cursor, step.reasonCode], [false, 'not-allowed', 'ANNOTATION_ARCHIVED_IMMUTABLE']);
    assert.deepEqual(session.preview().position, [0, 0, 0]);
  });

  it('B7-3 OPEN and IN_PROGRESS: the new position is allowed; release proposes it and the preview snaps back until the server confirms', () => {
    for (const status of ['OPEN', 'IN_PROGRESS'] as const) {
      const session = new PinDragSession(pin(status));
      const step = session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
      assert.equal(step.allowed, true, status);
      assert.equal(step.cursor, 'grab');
      assert.deepEqual(session.preview().position, [2, 0, 0]);
      assert.deepEqual(session.release(), { outcome: 'MOVED', position: [2, 0, 0], normal: [0, 1, 0] });
      assert.deepEqual(session.preview().position, [0, 0, 0]);
    }
  });

  it('B7-4 a blocked drag ends as BLOCKED with its reason code', () => {
    const session = new PinDragSession(pin('RESOLVED'));
    session.move({ position: [1, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.deepEqual(session.release(), { outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
  });

  it('B7-5 a click without moving, or a move back to the same anchor, is NO_MOVE (nothing to save)', () => {
    assert.deepEqual(new PinDragSession(pin('OPEN')).release(), { outcome: 'NO_MOVE' });
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [0, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.deepEqual(session.release(), { outcome: 'NO_MOVE' });
  });

  it('B7-6 if someone resolves the pin during the drag (realtime), the drag ends BLOCKED and the pin snaps back', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    const step = session.revalidate(pin('RESOLVED'));
    assert.equal(step.cursor, 'not-allowed');
    assert.deepEqual(session.preview().position, [0, 0, 0]);
    assert.deepEqual(session.release(), { outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
  });

  it('B7-7 a non-unit normal is rejected by the shared policy, not by viewport code', () => {
    const step = new PinDragSession(pin('OPEN')).move({ position: [2, 0, 0], normal: [0, 2, 0] }, DRAG_PX);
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
  it('B7-9 a press that travels at most 5 px is a click, not a drag (same tolerance as placement, #12): nothing moves, nothing is blocked, nothing is saved', () => {
    const open = new PinDragSession(pin('OPEN'));
    assert.equal(open.move({ position: [0.01, 0, 0], normal: [0, 1, 0] }, 5), null);
    assert.deepEqual(open.preview().position, [0, 0, 0]);
    assert.deepEqual(open.release(), { outcome: 'NO_MOVE' });

    const resolved = new PinDragSession(pin('RESOLVED'));
    assert.equal(resolved.move({ position: [0.01, 0, 0], normal: [0, 1, 0] }, 5), null);
    assert.deepEqual(resolved.release(), { outcome: 'NO_MOVE' }, 'a click on a locked pin shows no lock message');
  });

  it('B7-10 at 6 px the drag starts, and stays a drag even if the pointer comes back near where it started', () => {
    const session = new PinDragSession(pin('OPEN'));
    assert.equal(session.move({ position: [1, 0, 0], normal: [0, 1, 0] }, 6)?.allowed, true);
    assert.equal(session.move({ position: [0.5, 0, 0], normal: [0, 1, 0] }, 2)?.allowed, true);
    assert.deepEqual(session.release(), { outcome: 'MOVED', position: [0.5, 0, 0], normal: [0, 1, 0] });
  });

  it('B7-11 if the dragged pin is deleted by someone else (realtime), the drag ends as REMOVED with a message and nothing is saved', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.equal(session.revalidate(undefined).cursor, 'not-allowed');
    assert.deepEqual(session.release(), { outcome: 'REMOVED' });
    assert.equal(describeDragEnd({ outcome: 'REMOVED' }, true), 'Pin đã bị xoá trong lúc kéo.');
  });

  it('B7-12 a cancelled drag (pointercancel) ends as CANCELLED, snaps back and can no longer propose a move', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.deepEqual(session.cancel(), { outcome: 'CANCELLED' });
    assert.deepEqual(session.preview(), { position: [0, 0, 0], normal: [0, 1, 0] });
    assert.equal(session.move({ position: [3, 0, 0], normal: [0, 1, 0] }, DRAG_PX), null, 'no more steps after cancel');
    assert.deepEqual(session.release(), { outcome: 'CANCELLED' }, 'a late pointerup saves nothing');
    assert.equal(describeDragEnd({ outcome: 'CANCELLED' }, true), null);
  });

  it('B7-13 pointercancel ends the drag: the next pointerup anywhere (e.g. a sidebar click) does not save the cancelled move', () => {
    const element = new EventTarget();
    const win = new EventTarget();
    const calls: string[] = [];
    attachDragPointerListeners(element, win, {
      onMove: () => calls.push('move'),
      onUp: () => calls.push('up'),
      onCancel: () => calls.push('cancel'),
    });
    win.dispatchEvent(new Event('pointermove'));
    element.dispatchEvent(new Event('pointercancel'));
    win.dispatchEvent(new Event('pointerup')); // next click elsewhere
    win.dispatchEvent(new Event('pointermove'));
    assert.deepEqual(calls, ['move', 'cancel']);
  });

  it('B7-14 pointerup ends the drag once; a later pointercancel or pointerup does nothing', () => {
    const element = new EventTarget();
    const win = new EventTarget();
    const calls: string[] = [];
    const detach = attachDragPointerListeners(element, win, {
      onMove: () => calls.push('move'),
      onUp: () => calls.push('up'),
      onCancel: () => calls.push('cancel'),
    });
    win.dispatchEvent(new Event('pointerup'));
    win.dispatchEvent(new Event('pointerup'));
    element.dispatchEvent(new Event('pointercancel'));
    detach(); // idempotent
    assert.deepEqual(calls, ['up']);
  });

  it('B7-17 touch: a second finger neither moves nor ends the drag of the first one', () => {
    const element = new EventTarget();
    const win = new EventTarget();
    const calls: string[] = [];
    attachDragPointerListeners(element, win, {
      onMove: () => calls.push('move'),
      onUp: () => calls.push('up'),
      onCancel: () => calls.push('cancel'),
    }, 1);
    const from = (type: string, pointerId: number) => Object.assign(new Event(type), { pointerId });
    win.dispatchEvent(from('pointermove', 2));
    win.dispatchEvent(from('pointerup', 2));
    element.dispatchEvent(from('pointercancel', 2));
    assert.deepEqual(calls, [], 'the other finger is ignored');
    win.dispatchEvent(from('pointermove', 1));
    win.dispatchEvent(from('pointerup', 1));
    assert.deepEqual(calls, ['move', 'up']);
  });

  it('B7-31 the drag goes on when the pointer leaves the canvas (over the popover or the sidebar), and stops listening once it ends', () => {
    const element = new EventTarget();
    const win = new EventTarget(); // no DOM tree here: an event on `win` is one the canvas never sees
    const session = new PinDragSession(pin('RESOLVED'));
    const cursors: string[] = [];
    attachDragPointerListeners(element, win, {
      onMove: () => cursors.push(session.moveOffSurface(DRAG_PX)?.cursor ?? 'none'),
      onUp: () => cursors.push('up'),
      onCancel: () => cursors.push('cancel'),
    }, 1);
    const from = (type: string) => Object.assign(new Event(type), { pointerId: 1 });
    win.dispatchEvent(from('pointermove'));
    win.dispatchEvent(from('pointerup'));
    win.dispatchEvent(from('pointermove'));
    assert.deepEqual(cursors, ['not-allowed', 'up']);
    assert.ok(describeDragEnd(session.release(), true), 'the lock message is shown');
  });

  it('B7-15 a realtime update that moves the pin and locks it (RESOLVED) mid-drag shows the new server position right away', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    const latest: ViewportPinMarker = { ...pin('RESOLVED'), position: [5, 1, 0], normal: [1, 0, 0] };
    const step = session.revalidate(latest);
    assert.deepEqual([step.allowed, step.cursor, step.reasonCode], [false, 'not-allowed', 'SPATIAL_LOCKED_WHEN_RESOLVED']);
    assert.deepEqual([step.position, step.normal], [[5, 1, 0], [1, 0, 0]]);
    assert.deepEqual(session.preview(), { position: [5, 1, 0], normal: [1, 0, 0] }, 'no stale preview at the drag-start anchor');
    assert.deepEqual(session.release(), { outcome: 'BLOCKED', reasonCode: 'SPATIAL_LOCKED_WHEN_RESOLVED' });
  });

  it('B7-16 a realtime move of a still-OPEN pin mid-drag keeps the drag, and dropping back on the new server position is NO_MOVE', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    const latest: ViewportPinMarker = { ...pin('OPEN'), position: [5, 1, 0], normal: [1, 0, 0] };
    assert.equal(session.revalidate(latest).allowed, true);
    assert.deepEqual(session.preview().position, [2, 0, 0], 'the user is still dragging');
    session.move({ position: [5, 1, 0], normal: [1, 0, 0] }, DRAG_PX);
    assert.deepEqual(session.release(), { outcome: 'NO_MOVE' });
  });

  it('B7-18 Escape during a drag cancels it, never reaches the workspace (the pin stays selected), and the later pointerup saves nothing (#50)', () => {
    const { win, calls } = dragWithWorkspaceShortcuts();
    win.dispatchEvent(Object.assign(new Event('pointermove'), { pointerId: 1 }));
    const escape = win.key('keydown', 'Escape');
    win.dispatchEvent(Object.assign(new Event('pointerup'), { pointerId: 1 }));
    assert.deepEqual(calls, ['move', 'cancel']);
    assert.equal(escape.defaultPrevented, true);
  });

  it('B7-19 holding Escape down: the auto-repeated keydowns after the cancel do not deselect the pin either; a new press does reach the workspace', () => {
    const { win, calls, detach } = dragWithWorkspaceShortcuts();
    win.key('keydown', 'Escape');
    detach(); // the effect cleanup runs as soon as the drag state is cleared
    win.key('keydown', 'Escape', true);
    win.key('keydown', 'Escape', true);
    assert.deepEqual(calls, ['cancel']);
    win.key('keyup', 'Escape');
    win.key('keydown', 'Escape');
    assert.deepEqual(calls, ['cancel', 'workspace:Escape']);
  });

  it('B7-20 if the keyup is lost (window lost focus), the next new Escape press still reaches the workspace', () => {
    const { win, calls } = dragWithWorkspaceShortcuts();
    win.key('keydown', 'Escape');
    win.key('keydown', 'Escape');
    assert.deepEqual(calls, ['cancel', 'workspace:Escape']);
  });

  it('B7-21 other keys pass through and keep the drag; without a drag Escape belongs to the workspace', () => {
    const { win, calls, detach } = dragWithWorkspaceShortcuts();
    win.key('keydown', 'a');
    assert.deepEqual(calls, ['workspace:a']);
    detach(); // drag over
    win.key('keydown', 'Escape');
    assert.deepEqual(calls, ['workspace:a', 'workspace:Escape']);
  });
});

describe('[B7] Dragging a pin past the edge of the model', () => {
  const REASONS = { RESOLVED: 'SPATIAL_LOCKED_WHEN_RESOLVED', ARCHIVED: 'ANNOTATION_ARCHIVED_IMMUTABLE' } as const;

  for (const status of ['RESOLVED', 'ARCHIVED'] as const) {
    it(`B7-28 ${status}: blocked like on the model, with the same message on release; up to 5 px it is still a click`, () => {
      const session = new PinDragSession(pin(status));
      assert.equal(session.moveOffSurface(5), null);
      assert.deepEqual(session.release(), { outcome: 'NO_MOVE' });
      const decision = session.moveOffSurface(DRAG_PX);
      assert.equal(decision?.cursor, 'not-allowed');
      assert.deepEqual(decision?.position, [0, 0, 0]);
      const end = session.release();
      assert.deepEqual(end, { outcome: 'BLOCKED', reasonCode: REASONS[status] });
      assert.ok(describeDragEnd(end, true));
    });
  }

  it('B7-29 an open pin waits at its last place on the model and is dropped there', () => {
    const session = new PinDragSession(pin('OPEN'));
    assert.equal(session.moveOffSurface(DRAG_PX), null);
    assert.equal(session.hasStarted, false);
    session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, DRAG_PX);
    assert.equal(session.moveOffSurface(DRAG_PX), null);
    assert.deepEqual(session.release(), { outcome: 'MOVED', position: [2, 0, 0], normal: [0, 1, 0] });
  });

  it('B7-30 a pin resolved by someone else during the drag is locked off the model too; a deleted one reports nothing', () => {
    const session = new PinDragSession(pin('OPEN'));
    session.revalidate(pin('RESOLVED'));
    assert.equal(session.moveOffSurface(DRAG_PX)?.reasonCode, 'SPATIAL_LOCKED_WHEN_RESOLVED');
    session.revalidate(undefined);
    assert.equal(session.moveOffSurface(DRAG_PX), null);
  });
});
