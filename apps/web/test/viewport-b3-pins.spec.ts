import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SurfacePick, ViewportPinMarker } from '@spriter/shared';
import {
  PIN_STATUS_COLORS,
  isPinOccluded,
  pinDisplayPosition,
  pinSurfaceOffset,
} from '../src/viewport/pin-presentation.ts';
import { ThreeViewportBridge } from '../src/viewport/ThreeViewportBridge.ts';

const pin = (over: Partial<ViewportPinMarker> = {}): ViewportPinMarker => ({
  id: 'p1',
  position: [1, 2, 3],
  normal: [0, 1, 0],
  status: 'OPEN',
  selected: false,
  ...over,
});

const pick: SurfacePick = {
  position: [0, 0, 0],
  normal: [0, 0, 1],
  cameraState: { position: [0, 0, 5], target: [0, 0, 0] },
};

describe('[B3] Pin markers from setPins(): normal offset, status colours, selection, occlusion', () => {
  it('B3-1 pushes the display position out along the normal: P + n * epsilon', () => {
    assert.deepEqual(pinDisplayPosition(pin({ normal: [0, 1, 0] }), 0.01), [1, 2.01, 3]);
    const diag = pinDisplayPosition(pin({ position: [0, 0, 0], normal: [0.6, 0, 0.8] }), 0.5);
    assert.deepEqual(diag, [0.3, 0, 0.4]);
  });

  it('B3-2 does not change the stored annotation position (display-only offset)', () => {
    const p = pin();
    pinDisplayPosition(p, 0.2);
    assert.deepEqual(p.position, [1, 2, 3]);
  });

  it('B3-3 scales the surface offset with model size so pins neither sink nor float', () => {
    assert.ok(pinSurfaceOffset(0.005) < 0.001);
    assert.ok(pinSurfaceOffset(500) > 0.1);
    assert.equal(pinSurfaceOffset(500) / 500, pinSurfaceOffset(0.005) / 0.005);
  });

  it('B3-4 has a distinct colour for every annotation status', () => {
    const statuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'ARCHIVED'] as const;
    const colours = statuses.map((s) => PIN_STATUS_COLORS[s]);
    assert.equal(new Set(colours).size, 4);
  });

  it('B3-5 treats a pin as occluded only when geometry is hit clearly in front of it', () => {
    assert.equal(isPinOccluded(undefined, 10, 0.01), false); // ray hit nothing
    assert.equal(isPinOccluded(9.995, 10, 0.01), false); // hit is the pin's own surface
    assert.equal(isPinOccluded(4, 10, 0.01), true); // wall in front
  });

  it('B3-6 bridge renders pins pushed through setPins() and reports pin clicks via onPinSelected', () => {
    const bridge = new ThreeViewportBridge();
    const selected: string[] = [];
    bridge.onPinSelected((id) => selected.push(id));
    bridge.setPins([pin({ id: 'a' }), pin({ id: 'b', selected: true, status: 'RESOLVED' })]);

    const snapshot = bridge.getSnapshot();
    assert.deepEqual(snapshot.pins.map((p) => [p.id, p.selected, p.status]), [['a', false, 'OPEN'], ['b', true, 'RESOLVED']]);

    bridge.emitPinClick('b');
    assert.deepEqual(selected, ['b']);
    bridge.emitPinClick('unknown');
    assert.deepEqual(selected, ['b'], 'clicks on pins that are not rendered are ignored');
  });

  it('B3-7 bridge emits surface picks only in placement mode and only when the pick is valid', () => {
    const bridge = new ThreeViewportBridge();
    const picks: SurfacePick[] = [];
    bridge.onSurfacePicked((p) => picks.push(p));

    assert.equal(bridge.emitSurfacePick(pick), false, 'not in placement mode');
    bridge.setPlacementMode(true);
    assert.equal(bridge.getSnapshot().placementMode, true);
    assert.equal(bridge.emitSurfacePick({ ...pick, normal: [0, 0, 2] }), false, 'non-unit normal rejected');
    assert.equal(bridge.emitSurfacePick(pick), true);
    assert.equal(picks.length, 1);
  });
});
