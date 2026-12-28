import type { PolicyReasonCode, Vec3 } from '@spriter/shared';
import type { CameraState, ViewportPinMarker } from './bridge.ts';
import { type PinDragDecision, evaluatePinDrag } from './pin-drag-guard.ts';
import { CLICK_MOVE_TOLERANCE_PX } from './surface-pick.ts';

export type PinDragEnd =
  | { outcome: 'BLOCKED'; reasonCode: PolicyReasonCode }
  | { outcome: 'MOVED'; position: Vec3; normal: Vec3 }
  | { outcome: 'NO_MOVE' }
  | { outcome: 'REMOVED' }
  | { outcome: 'CANCELLED' };

/** A move the viewport proposes after a successful drag; the host saves it (PATCH) and the store applies the server snapshot. */
export interface PinMoveRequest {
  annotationId: string;
  position: Vec3;
  normal: Vec3;
  /** Model-local view the pin was dropped from; saved too, so selecting the pin does not fly back to a view that hides it. */
  cameraState?: CameraState;
}

function sameVec(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * [B7] One pointer drag on a 3D pin. Every step goes through evaluatePinDrag, i.e.
 * evaluateAnnotationMutation from @spriter/shared (rule R6, issue #17): a RESOLVED or ARCHIVED pin
 * never moves and the cursor becomes not-allowed.
 *
 * A press only becomes a drag once the pointer has travelled more than CLICK_MOVE_TOLERANCE_PX (5 px,
 * the same tolerance as placement clicks, #12); before that it is a click and nothing is proposed.
 *
 * release() only proposes the new anchor (MOVED). The preview snaps back, and the pin moves for real
 * when the store applies the server's snapshot, so the server stays the source of truth.
 */
export class PinDragSession {
  private pin: ViewportPinMarker;
  private anchor: { position: Vec3; normal: Vec3 };
  private current: { position: Vec3; normal: Vec3 };
  private lastDecision: PinDragDecision | null = null;
  private started = false;
  private removed = false;
  private cancelled = false;

  public constructor(pin: ViewportPinMarker) {
    this.pin = pin;
    this.anchor = { position: [...pin.position], normal: [...pin.normal] };
    this.current = { position: [...pin.position], normal: [...pin.normal] };
  }

  public get annotationId(): string {
    return this.pin.id;
  }

  /** True once the press travelled more than 5 px, i.e. it is a drag and no longer a click. */
  public get hasStarted(): boolean {
    return this.started;
  }

  /**
   * One pointer move. `pointerTravelPx` is the distance from the pointer-down point. Returns null while
   * the press is still a click (travel <= 5 px and the drag has not started) or after the pin was removed.
   */
  public move(candidate: { position: Vec3; normal: Vec3 }, pointerTravelPx: number): PinDragDecision | null {
    if (this.removed || this.cancelled) return null;
    if (!this.started) {
      if (pointerTravelPx <= CLICK_MOVE_TOLERANCE_PX) return null;
      this.started = true;
    }
    return this.step(candidate);
  }

  /**
   * One pointer move that is not over the surface, so there is no new place to propose. An open pin waits
   * at its last place (null). A locked pin is still reported as blocked: its cursor and message must not
   * depend on where the pointer is.
   */
  public moveOffSurface(pointerTravelPx: number): PinDragDecision | null {
    const { reasonCode } = evaluatePinDrag(this.pin, this.current);
    if (reasonCode !== 'SPATIAL_LOCKED_WHEN_RESOLVED' && reasonCode !== 'ANNOTATION_ARCHIVED_IMMUTABLE') return null;
    return this.move(this.current, pointerTravelPx);
  }

  /**
   * Re-checks the drag against the latest pin (e.g. a realtime update made it RESOLVED). Pass undefined
   * when the pin is gone (deleted by someone else): the drag then ends as REMOVED.
   *
   * If the server moved the pin, its new position becomes the anchor. When the drag is now blocked
   * (locked or archived), the preview shows that latest server position at once instead of the
   * drag-start one.
   */
  public revalidate(latest: ViewportPinMarker | undefined): PinDragDecision {
    if (!latest) {
      this.removed = true;
      this.current = { position: [...this.anchor.position], normal: [...this.anchor.normal] };
      return { allowed: false, cursor: 'not-allowed', position: this.preview().position, normal: this.preview().normal };
    }
    if (!sameVec(latest.position, this.anchor.position) || !sameVec(latest.normal, this.anchor.normal)) {
      this.anchor = { position: [...latest.position], normal: [...latest.normal] };
      if (!this.started) this.current = { position: [...latest.position], normal: [...latest.normal] };
    }
    this.pin = { ...latest, position: this.anchor.position, normal: this.anchor.normal };
    if (!this.started) return evaluatePinDrag(this.pin, this.current);
    // A blocked step returns the (new) anchor, so the preview jumps to the server position.
    return this.step(this.current);
  }

  /** pointercancel or Escape: the drag is dropped, the preview snaps back and nothing can be proposed any more. */
  public cancel(): PinDragEnd {
    this.cancelled = true;
    this.current = { position: [...this.anchor.position], normal: [...this.anchor.normal] };
    return { outcome: 'CANCELLED' };
  }

  public preview(): { position: Vec3; normal: Vec3 } {
    return { position: [...this.current.position], normal: [...this.current.normal] };
  }

  public release(): PinDragEnd {
    const decision = this.lastDecision;
    const proposed = this.current;
    this.current = { position: [...this.anchor.position], normal: [...this.anchor.normal] };
    if (this.removed) return { outcome: 'REMOVED' };
    if (this.cancelled) return { outcome: 'CANCELLED' };
    if (!decision) return { outcome: 'NO_MOVE' };
    if (!decision.allowed && decision.reasonCode) return { outcome: 'BLOCKED', reasonCode: decision.reasonCode };
    if (sameVec(proposed.position, this.anchor.position) && sameVec(proposed.normal, this.anchor.normal)) {
      return { outcome: 'NO_MOVE' };
    }
    return { outcome: 'MOVED', position: [...proposed.position], normal: [...proposed.normal] };
  }

  private step(candidate: { position: Vec3; normal: Vec3 }): PinDragDecision {
    const decision = evaluatePinDrag(this.pin, candidate);
    this.lastDecision = decision;
    this.current = { position: decision.position, normal: decision.normal };
    return decision;
  }
}

/** User-facing message after a drag, or null when there is nothing to say. */
export function describeDragEnd(end: PinDragEnd, canSaveMove: boolean): string | null {
  if (end.outcome === 'BLOCKED') {
    if (end.reasonCode === 'SPATIAL_LOCKED_WHEN_RESOLVED') return 'Pin đã RESOLVED nên vị trí bị khóa.';
    if (end.reasonCode === 'ANNOTATION_ARCHIVED_IMMUTABLE') return 'Pin đã lưu trữ (ARCHIVED), không thể di chuyển.';
    return 'Không di chuyển được pin tới vị trí này.';
  }
  if (end.outcome === 'REMOVED') return 'Pin đã bị xoá trong lúc kéo.';
  if (end.outcome === 'MOVED' && !canSaveMove) return 'Chưa lưu vị trí mới: trang này chưa nối việc lưu vị trí pin.';
  return null;
}
