import type { AnnotationDomainSnapshot, Vec3 } from '@spriter/shared';
import type { PinMoveRequest } from './pin-drag-session.ts';

/** Same shape as AnnotationApiPort.patchAnnotation's result (declared here so viewport does not import features, rule R4). */
export type PinMovePatchResult =
  | { ok: true; data: AnnotationDomainSnapshot }
  | { ok: false; statusCode: 409 | 422; errorCode: string; serverSnapshot?: AnnotationDomainSnapshot };

export interface PinMoveSaveDeps {
  api: {
    patchAnnotation(id: string, payload: { expectedVersion: number; position: Vec3; normal: Vec3 }): Promise<PinMovePatchResult>;
  };
  store: {
    getAnnotations(): ReadonlyArray<AnnotationDomainSnapshot>;
    upsertSnapshot(snapshot: AnnotationDomainSnapshot): boolean;
  };
}

const LOCK_MESSAGES: Record<string, string> = {
  SPATIAL_LOCKED_WHEN_RESOLVED: 'Pin đã RESOLVED nên vị trí bị khóa.',
  ANNOTATION_ARCHIVED_IMMUTABLE: 'Pin đã lưu trữ (ARCHIVED), không thể di chuyển.',
};

/**
 * [B7] Saves a dragged pin: PATCH { expectedVersion, position, normal }. The pin moves only when the
 * server's snapshot is applied to the store. On 409 the server snapshot wins. Returns a message for
 * the user, or null when the move was saved.
 */
export async function savePinMove(deps: PinMoveSaveDeps, move: PinMoveRequest): Promise<string | null> {
  const current = deps.store.getAnnotations().find((a) => a.id === move.annotationId);
  if (!current) return 'Không tìm thấy annotation để lưu vị trí.';
  let result: PinMovePatchResult;
  try {
    result = await deps.api.patchAnnotation(move.annotationId, {
      expectedVersion: current.version,
      position: move.position,
      normal: move.normal,
    });
  } catch (error) {
    return `Không lưu được vị trí mới: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (result.ok) {
    deps.store.upsertSnapshot(result.data);
    return null;
  }
  if (result.statusCode === 409 && result.serverSnapshot) {
    deps.store.upsertSnapshot(result.serverSnapshot);
    return 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.';
  }
  return LOCK_MESSAGES[result.errorCode] ?? `Không lưu được vị trí mới (${result.errorCode}).`;
}
