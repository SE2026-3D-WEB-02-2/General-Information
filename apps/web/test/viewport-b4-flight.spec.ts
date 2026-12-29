import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import CameraControls from 'camera-controls';
import { Box3, Matrix4, PerspectiveCamera, Quaternion, Raycaster, Sphere, Spherical, Vector2, Vector3, Vector4 } from 'three';
import type { CameraState } from '../src/viewport/bridge.ts';
import { CameraFlight } from '../src/viewport/camera-flight.ts';

// The two browser globals camera-controls needs to be created and to receive a press in Node.
(globalThis as { DOMRect?: unknown }).DOMRect ??= class {
  x: number;
  y: number;
  width: number;
  height: number;
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
  }
  get left() { return this.x; }
  get top() { return this.y; }
};
CameraControls.install({ THREE: { Vector2, Vector3, Vector4, Quaternion, Matrix4, Spherical, Box3, Sphere, Raycaster } });

const FRAME_S = 1 / 60;
const START: CameraState = { position: [0, 0, 10], target: [0, 0, 0] };
const GOAL: CameraState = { position: [30, 12, 4], target: [20, 5, 0] };

/** The real camera-controls on a fake canvas, wired like ViewportScene, so the real gesture handlers run. */
function viewport() {
  const camera = new PerspectiveCamera(50, 4 / 3, 0.01, 1000);
  const controls = new CameraControls(camera);
  const ownerDocument = new EventTarget();
  const canvas = Object.assign(new EventTarget(), {
    style: {} as Record<string, string>,
    ownerDocument,
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  });
  const flight = new CameraFlight(controls);
  const disconnect = flight.connect(canvas);
  controls.connect(canvas as unknown as HTMLElement);
  void controls.setLookAt(...START.position, ...START.target, false);
  const frames = (count: number) => {
    for (let i = 0; i < count; i++) controls.update(FRAME_S);
  };
  frames(3);
  const pointer = (type: string, x: number, y: number, buttons: number) =>
    Object.assign(new Event(type, { cancelable: true }), { pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, movementX: 0, movementY: 0, buttons });
  return {
    camera,
    controls,
    flight,
    disconnect,
    frames,
    press: (buttons = 1) => canvas.dispatchEvent(pointer('pointerdown', 400, 300, buttons)),
    drag: (x: number, y: number, buttons = 1) => ownerDocument.dispatchEvent(pointer('pointermove', x, y, buttons)),
    release: () => ownerDocument.dispatchEvent(pointer('pointerup', 400, 300, 0)),
    wheel: (deltaY: number) => canvas.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }), { deltaY, deltaX: 0, deltaMode: 0, ctrlKey: false, clientX: 400, clientY: 300 })),
    target: () => controls.getTarget(new Vector3(), false),
    distance: () => controls.distance,
  };
}

const near = (a: Vector3, b: Vector3, message: string, eps = 1e-6) => assert.ok(a.distanceTo(b) < eps, `${message}: ${a.toArray()} vs ${b.toArray()}`);

describe('[B4] A drag or wheel ends a focusCamera / reset-view flight where the camera is', () => {
  it('B4-9 without a gesture the flight reaches its goal and then counts as over', () => {
    const v = viewport();
    v.flight.flyTo(GOAL);
    assert.equal(v.flight.isFlying, true);
    v.frames(600);
    near(v.camera.position, new Vector3(...GOAL.position), 'position', 1e-3);
    near(v.target(), new Vector3(...GOAL.target), 'target', 1e-3);
    assert.equal(v.flight.isFlying, false);
  });

  for (const [gesture, buttons] of [['orbit', 1], ['pan', 2]] as const) {
    it(`B4-10 pressing to ${gesture} mid-flight: no jump on the press, and the camera never goes on to the old goal`, () => {
      const v = viewport();
      v.flight.flyTo(GOAL);
      v.frames(10);
      const position = v.camera.position.clone();
      const target = v.target();
      const distance = v.distance();
      assert.ok(target.length() > 1 && target.distanceTo(new Vector3(...GOAL.target)) > 1, 'really mid-flight');

      v.press(buttons);
      assert.equal(v.flight.isFlying, false);
      near(v.camera.position, position, 'no jump on the press');
      v.frames(120);
      near(v.camera.position, position, 'holding still keeps the camera still');
      near(v.target(), target, 'target');

      v.drag(440, 300, buttons);
      v.frames(120);
      v.release();
      assert.ok(v.camera.position.distanceTo(position) > 0.1, 'the drag itself still works');
      assert.ok(Math.abs(v.distance() - distance) < 1e-6, 'the zoom of the flight is not continued');
      if (gesture === 'orbit') near(v.target(), target, 'an orbit turns around the point where the flight stopped');
    });
  }

  it('B4-11 a wheel step mid-flight zooms from the current view: only the distance changes, without a push from the flight', () => {
    const v = viewport();
    v.flight.flyTo(GOAL);
    v.frames(10);
    const target = v.target();
    const direction = v.camera.position.clone().sub(target).normalize();
    const start = v.distance();
    assert.ok(start > 10, 'the flight is moving the camera away');

    v.wheel(-5); // zoom in a little: a leftover speed of the flight would win over this step
    let previous = start;
    for (let i = 0; i < 120; i++) {
      v.frames(1);
      assert.ok(v.distance() <= previous + 1e-9, `frame ${i}: zooming in never moves away`);
      previous = v.distance();
    }
    assert.ok(v.distance() < start);
    near(v.target(), target, 'target');
    near(v.camera.position.clone().sub(v.target()).normalize(), direction, 'direction');
  });

  it('B4-12 without a flight the gestures are left to camera-controls: quick wheel steps add up', () => {
    const plain = viewport();
    plain.disconnect();
    const wired = viewport();
    for (const v of [plain, wired]) {
      for (let i = 0; i < 5; i++) {
        v.wheel(-100);
        v.frames(2);
      }
      v.press();
      v.drag(450, 320);
      v.frames(120);
    }
    assert.ok(wired.distance() < 9);
    near(wired.camera.position, plain.camera.position, 'same as camera-controls alone', 1e-12);
  });

  it('B4-13 the gestures after the cancelling one are not cut short either', () => {
    const v = viewport();
    v.flight.flyTo(GOAL);
    v.frames(10);
    v.wheel(-100);
    const goal = v.controls.getSpherical(new Spherical()).radius;
    v.frames(1);
    v.wheel(-100);
    assert.ok(v.controls.getSpherical(new Spherical()).radius < goal, 'the second step adds to the first');
  });

  it('B4-14 a tiny model: the flight still counts while it is visible, although its distances are under restThreshold', () => {
    const v = viewport();
    void v.controls.setLookAt(0, 0, 0.004, 0, 0, 0, false);
    v.frames(3);
    v.flight.flyTo({ position: [0.003, 0, 0.004], target: [0.003, 0, 0] });
    v.frames(5);
    assert.equal(v.flight.isFlying, true);
    const target = v.target();
    v.wheel(-100);
    v.frames(120);
    near(v.target(), target, 'target', 1e-9);
  });

  it('B4-15 invalid views are ignored, and after disconnect nothing listens any more', () => {
    const v = viewport();
    v.flight.flyTo({ position: [Number.NaN, 0, 0], target: [0, 0, 0] });
    assert.equal(v.flight.isFlying, false);
    v.disconnect();
    v.flight.flyTo(GOAL);
    v.wheel(-100);
    assert.equal(v.flight.isFlying, true);
  });

  it('B4-16 a wheel that camera-controls ignores (disabled while a pin is dragged) does not stop the flight', () => {
    const v = viewport();
    v.flight.flyTo(GOAL);
    v.frames(5);
    v.controls.enabled = false;
    v.wheel(-100);
    assert.equal(v.flight.isFlying, true);
  });
});
