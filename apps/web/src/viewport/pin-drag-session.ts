import type { PolicyReasonCode, Vec3 } from '@spriter/shared';
import type { ViewportPinMarker } from './bridge.ts';
import { type PinDragDecision, evaluatePinDrag } from './pin-drag-guard.ts';

export type PinDragEnd =
  | { outcome: 'BLOCKED'; reasonCode: PolicyReasonCode }
  | { outcome: 'MOVED'; position: Vec3; normal: Vec3 }
  | { outcome: 'NO_MOVE' };

/** A move the viewport proposes after a successful drag; the host saves it (PATCH) and the store applies the server snapshot. */
export interface PinMoveRequest {
  annotationId: string;
  position: Vec3;
  normal: Vec3;
}

function sameVec(a: Vec3, b: Vec3): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * [B7] One pointer drag on a 3D pin. Every step goes through evaluatePinDrag, i.e.
 * evaluateAnnotationMutation from @spriter/shared (rule R6, issue #17): a RESOLVED or ARCHIVED pin
 * never moves and the cursor becomes not-allowed.
 *
 * release() only proposes the new anchor (MOVED). The preview snaps back, and the pin moves for real
 * when the store applies the server's snapshot, so the server stays the source of truth.
 */
export class PinDragSession {
  private pin: ViewportPinMarker;
  private readonly anchor: { position: Vec3; normal: Vec3 };
  private current: { position: Vec3; normal: Vec3 };
  private lastDecision: PinDragDecision | null = null;

  public constructor(pin: ViewportPinMarker) {
    this.pin = pin;
    this.anchor = { position: [...pin.position], normal: [...pin.normal] };
    this.current = { position: [...pin.position], normal: [...pin.normal] };
  }

  public get annotationId(): string {
    return this.pin.id;
  }

  public move(candidate: { position: Vec3; normal: Vec3 }): PinDragDecision {
    const decision = evaluatePinDrag(this.pin, candidate);
    this.lastDecision = decision;
    this.current = { position: decision.position, normal: decision.normal };
    return decision;
  }

  /** Re-checks the drag against the latest pin (e.g. a realtime update made it RESOLVED). */
  public revalidate(latest: ViewportPinMarker): PinDragDecision {
    this.pin = { ...latest, position: this.anchor.position, normal: this.anchor.normal };
    return this.move(this.current);
  }

  public preview(): { position: Vec3; normal: Vec3 } {
    return { position: [...this.current.position], normal: [...this.current.normal] };
  }

  public release(): PinDragEnd {
    const decision = this.lastDecision;
    const proposed = this.current;
    this.current = { position: [...this.anchor.position], normal: [...this.anchor.normal] };
    if (!decision) return { outcome: 'NO_MOVE' };
    if (!decision.allowed && decision.reasonCode) return { outcome: 'BLOCKED', reasonCode: decision.reasonCode };
    if (sameVec(proposed.position, this.anchor.position) && sameVec(proposed.normal, this.anchor.normal)) {
      return { outcome: 'NO_MOVE' };
    }
    return { outcome: 'MOVED', position: [...proposed.position], normal: [...proposed.normal] };
  }
}

/** User-facing message after a drag, or null when there is nothing to say. */
export function describeDragEnd(end: PinDragEnd, canSaveMove: boolean): string | null {
  if (end.outcome === 'BLOCKED') {
    if (end.reasonCode === 'SPATIAL_LOCKED_WHEN_RESOLVED') return 'Pin đã RESOLVED nên vị trí bị khóa.';
    if (end.reasonCode === 'ANNOTATION_ARCHIVED_IMMUTABLE') return 'Pin đã lưu trữ (ARCHIVED), không thể di chuyển.';
    return 'Không di chuyển được pin tới vị trí này.';
  }
  if (end.outcome === 'MOVED' && !canSaveMove) return 'Chưa lưu vị trí mới: trang này chưa nối việc lưu vị trí pin.';
  return null;
}
