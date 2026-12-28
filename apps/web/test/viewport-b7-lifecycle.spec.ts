import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ViewportPinMarker } from '@spriter/shared';
import { DragInteraction } from '../src/viewport/drag-interaction.ts';
import { PinDragSession } from '../src/viewport/pin-drag-session.ts';
import { retainDisposable } from '../src/viewport/retain-disposable.ts';

const openPin: ViewportPinMarker = { id: 'p1', position: [0, 0, 0], normal: [0, 1, 0], status: 'OPEN', selected: true };

function resource() {
  return { disposed: 0, dispose() { this.disposed++; } };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('[B7][B8] GPU resources, camera controls and cursor survive StrictMode and unmount (#50)', () => {
  it('B7-22 StrictMode (mount, cleanup, mount) does not dispose a resource that is still used', async () => {
    const r = resource();
    const release = retainDisposable(r);
    release();
    const releaseAgain = retainDisposable(r);
    await settle();
    assert.equal(r.disposed, 0);
    releaseAgain();
    await settle();
    assert.equal(r.disposed, 1);
  });

  it('B7-23 a real unmount disposes once, even if the cleanup runs twice or StrictMode released it before', async () => {
    const r = resource();
    retainDisposable(r)();
    const release = retainDisposable(r);
    release();
    release();
    await settle();
    assert.equal(r.disposed, 1);
  });

  it('B7-24 a resource used by two owners is kept until both let go', async () => {
    const r = resource();
    const a = retainDisposable(r);
    const b = retainDisposable(r);
    a();
    a();
    await settle();
    assert.equal(r.disposed, 0);
    b();
    await settle();
    assert.equal(r.disposed, 1);
  });

  it('B7-25 unmounting mid-drag gives the camera controls and the cursor back; ending twice is harmless', () => {
    const controls = { enabled: true };
    const element = { style: { cursor: '' } };
    const interaction = new DragInteraction(controls, element, () => '');
    const session = new PinDragSession(openPin);
    interaction.press();
    assert.equal(controls.enabled, false);
    const decision = session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, 20);
    interaction.showDecision(session, decision!);
    assert.equal(element.style.cursor, 'grabbing');
    interaction.end();
    assert.deepEqual([controls.enabled, element.style.cursor], [true, '']);
    element.style.cursor = 'crosshair';
    interaction.end();
    assert.equal(element.style.cursor, 'crosshair', 'without a drag, end() leaves the cursor alone');
  });

  it('B7-26 a peer update while the press is still a click (<= 5 px) does not change the cursor, also when it locks the pin', () => {
    const element = { style: { cursor: '' } };
    const interaction = new DragInteraction({ enabled: true }, element, () => '');
    const session = new PinDragSession(openPin);
    interaction.press();
    interaction.showDecision(session, session.revalidate({ ...openPin }));
    assert.equal(element.style.cursor, '');
    interaction.showDecision(session, session.revalidate({ ...openPin, status: 'RESOLVED' }));
    assert.equal(element.style.cursor, '');
    interaction.showDecision(session, session.move({ position: [2, 0, 0], normal: [0, 1, 0] }, 6)!);
    assert.equal(element.style.cursor, 'not-allowed');
  });

  it('B7-27 placement mode switched on during the drag: the crosshair comes back when the drag ends', () => {
    const element = { style: { cursor: '' } };
    let placement = false;
    const interaction = new DragInteraction({ enabled: true }, element, () => (placement ? 'crosshair' : ''));
    interaction.press();
    placement = true;
    interaction.end();
    assert.equal(element.style.cursor, 'crosshair');
  });
});
