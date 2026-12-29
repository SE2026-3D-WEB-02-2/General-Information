import type CameraControls from 'camera-controls';
import { Vector3 } from 'three';
import type { CameraState } from './bridge.ts';
import { focusCameraWithControls, isValidCameraState } from './camera-focus.ts';

/** The part of camera-controls a flight needs. */
export type FlightControls = Pick<
  CameraControls,
  'enabled' | 'setLookAt' | 'getPosition' | 'getTarget' | 'update' | 'addEventListener' | 'removeEventListener'
>;

/**
 * [B4] Animated camera moves the user did not steer: focusCamera and "Đặt lại góc nhìn". The first
 * drag or wheel ends the flight where the camera is at that moment. Left alone, camera-controls stops
 * only the part the gesture drives (a rotate stops the angles, a wheel stops nothing), so the camera
 * would keep flying to the old goal under the user's hand.
 */
export class CameraFlight {
  private readonly controls: FlightControls;
  private flying = false;

  public constructor(controls: FlightControls) {
    this.controls = controls;
  }

  public get isFlying(): boolean {
    return this.flying;
  }

  /** Flies to a view in world space. An invalid view is ignored. */
  public flyTo(worldState: CameraState): void {
    if (!isValidCameraState(worldState)) return;
    this.flying = true;
    void focusCameraWithControls(this.controls, worldState);
  }

  /**
   * Freezes the camera at its current pose. Not controls.stop(): that jumps to the end of the flight.
   * update(0) clears the velocity of the flight, which would otherwise push the user's first move.
   */
  public cancel(): void {
    if (!this.flying) return;
    this.flying = false;
    const position = this.controls.getPosition(new Vector3(), false);
    const target = this.controls.getTarget(new Vector3(), false);
    void this.controls.setLookAt(...position.toArray(), ...target.toArray(), false);
    this.controls.update(0);
  }

  /**
   * Listens for the user's gestures. Call it BEFORE controls.connect(element): the wheel listener has to
   * run before the one of camera-controls, which adds the wheel step and sends no 'controlstart'.
   */
  public connect(element: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>): () => void {
    const onControlStart = () => this.cancel(); // sent on the press, before the first drag step
    const onWheel = () => {
      if (this.controls.enabled) this.cancel();
    };
    // 'sleep', not 'rest': 'rest' is sent up to 0.01 world units early (still mid-flight on a tiny
    // model), and never when the camera was already at the goal.
    const onSleep = () => {
      this.flying = false;
    };
    this.controls.addEventListener('controlstart', onControlStart);
    this.controls.addEventListener('sleep', onSleep);
    element.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      this.controls.removeEventListener('controlstart', onControlStart);
      this.controls.removeEventListener('sleep', onSleep);
      element.removeEventListener('wheel', onWheel);
    };
  }
}
