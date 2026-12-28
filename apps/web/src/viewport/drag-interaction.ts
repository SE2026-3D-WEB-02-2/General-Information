import type { PinDragDecision } from './pin-drag-guard.ts';
import type { PinDragSession } from './pin-drag-session.ts';

/**
 * [B7] What a pin press takes from the rest of the viewport: the camera controls and the canvas
 * cursor. Every way a drag can end (release, cancel, pin deleted, unmount) goes through end(), which
 * gives both back. end() does nothing when no press is active, so it is safe as an unmount cleanup.
 */
export class DragInteraction {
  private active = false;
  private readonly controls: { enabled: boolean };
  private readonly element: { style: { cursor: string } };
  private readonly restCursor: () => string;

  /** `restCursor` is the cursor without a drag (crosshair in placement mode). */
  public constructor(controls: { enabled: boolean }, element: { style: { cursor: string } }, restCursor: () => string) {
    this.controls = controls;
    this.element = element;
    this.restCursor = restCursor;
  }

  public press(): void {
    this.active = true;
    this.controls.enabled = false;
  }

  /** Shows the guard's decision, but only once the press became a drag (more than 5 px of travel). */
  public showDecision(session: PinDragSession, decision: PinDragDecision): void {
    if (!this.active || !session.hasStarted) return;
    this.element.style.cursor = decision.allowed ? 'grabbing' : 'not-allowed';
  }

  public end(): void {
    if (!this.active) return;
    this.active = false;
    this.controls.enabled = true;
    this.element.style.cursor = this.restCursor();
  }
}
