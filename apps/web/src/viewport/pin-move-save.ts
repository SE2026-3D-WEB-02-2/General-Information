import type { AnnotationDomainSnapshot, CameraState, Vec3 } from '@spriter/shared';
import type { PinMoveRequest } from './pin-drag-session.ts';

/** Same shape as AnnotationApiPort.patchAnnotation's result (declared here so viewport does not import features, rule R4). */
export type PinMovePatchResult =
  | { ok: true; data: AnnotationDomainSnapshot }
  | { ok: false; statusCode: 409 | 422; errorCode: string; serverSnapshot?: AnnotationDomainSnapshot };

export interface PinMoveSaveDeps {
  api: {
    patchAnnotation(id: string, payload: { expectedVersion: number; position: Vec3; normal: Vec3; cameraState?: CameraState }): Promise<PinMovePatchResult>;
  };
  store: {
    getAnnotations(): ReadonlyArray<AnnotationDomainSnapshot>;
    upsertSnapshot(snapshot: AnnotationDomainSnapshot): boolean;
  };
  /** The move lost to a newer version (409). Called after the server snapshot was applied to the store. */
  onConflict?: (serverSnapshot: AnnotationDomainSnapshot, attemptedPatch: { position: Vec3; normal: Vec3 }) => void;
}

const LOCK_MESSAGES: Record<string, string> = {
  SPATIAL_LOCKED_WHEN_RESOLVED: 'Pin đã RESOLVED nên vị trí bị khóa.',
  ANNOTATION_ARCHIVED_IMMUTABLE: 'Pin đã lưu trữ (ARCHIVED), không thể di chuyển.',
};

/**
 * [B7] Saves a dragged pin: PATCH { expectedVersion, position, normal, cameraState? }. The pin moves only when the
 * server's snapshot is applied to the store. On 409 the server snapshot wins. Returns a message for
 * the user, or null when the move was saved.
 *
 * `baseVersion` is the version the drag started from. Pass it whenever it is known: if someone else
 * saved the pin during the drag, the store already holds their newer version, and sending that one
 * would silently overwrite their position (review on #46). With the drag-start version the server
 * answers 409 and their position is kept. Without it the current store version is used.
 */
export async function savePinMove(deps: PinMoveSaveDeps, move: PinMoveRequest, baseVersion?: number): Promise<string | null> {
  return (await patchPin(deps, move, baseVersion)).message;
}

async function patchPin(
  deps: PinMoveSaveDeps,
  move: PinMoveRequest,
  baseVersion?: number,
): Promise<{ message: string | null; saved?: { from: number; to: number } }> {
  const find = () => deps.store.getAnnotations().find((a) => a.id === move.annotationId);
  const current = find();
  if (!current) return { message: 'Không tìm thấy annotation để lưu vị trí.' };
  const expectedVersion = baseVersion ?? current.version;
  let result: PinMovePatchResult;
  try {
    result = await deps.api.patchAnnotation(move.annotationId, {
      expectedVersion,
      position: move.position,
      normal: move.normal,
      ...(move.cameraState ? { cameraState: move.cameraState } : {}),
    });
  } catch (error) {
    return { message: `Không lưu được vị trí mới: ${error instanceof Error ? error.message : String(error)}` };
  }
  // The pin left the store while the request was running (deleted by someone, logout, another model):
  // applying the answer would bring it back.
  const gone = !find();
  if (result.ok) {
    if (!gone) deps.store.upsertSnapshot(result.data);
    return { message: null, saved: { from: expectedVersion, to: result.data.version } };
  }
  if (result.statusCode === 409 && result.serverSnapshot) {
    if (gone) return { message: null };
    deps.store.upsertSnapshot(result.serverSnapshot);
    deps.onConflict?.(result.serverSnapshot, { position: move.position, normal: move.normal });
    return { message: 'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.' };
  }
  return { message: LOCK_MESSAGES[result.errorCode] ?? `Không lưu được vị trí mới (${result.errorCode}).` };
}

/**
 * [B7] Remembers the version each drag started from (beginDrag at pointer-down) and sends it with the
 * save, so a concurrent save by someone else ends in 409 instead of being overwritten. Each recorded
 * version is used once.
 *
 * Dragging the same pin again before the first save is answered starts from the version that save is
 * about to replace. Saves of one pin therefore run one after the other, and a drag based on a version my
 * own saves replaced continues from the version the last of them produced, however many are queued (#50).
 * Anyone else's save breaks that chain and still gives 409.
 */
export function createPinMoveSaver(deps: PinMoveSaveDeps): {
  beginDrag(annotationId: string): void;
  save(move: PinMoveRequest): Promise<string | null>;
} {
  const baseVersions = new Map<string, number>();
  const inFlight = new Map<string, Promise<unknown>>();
  /** Per pin: version one of my saves replaced -> version it produced. */
  const ownSaves = new Map<string, Map<number, number>>();

  function followOwnSaves(annotationId: string, baseVersion: number | undefined): number | undefined {
    const own = ownSaves.get(annotationId);
    let version = baseVersion;
    // Versions only grow, so this ends.
    for (let next = version; next !== undefined; next = own?.get(next)) version = next;
    return version;
  }

  async function saveAfter(previous: Promise<unknown> | undefined, move: PinMoveRequest, baseVersion?: number): Promise<string | null> {
    if (previous) await previous;
    const { message, saved } = await patchPin(deps, move, followOwnSaves(move.annotationId, baseVersion));
    if (saved && saved.to > saved.from) {
      const own = ownSaves.get(move.annotationId) ?? new Map<number, number>();
      ownSaves.set(move.annotationId, own.set(saved.from, saved.to));
    }
    return message;
  }

  return {
    beginDrag(annotationId) {
      // Nothing of mine is pending: the store version is the base, older links are no longer needed.
      if (!inFlight.has(annotationId)) ownSaves.delete(annotationId);
      const current = deps.store.getAnnotations().find((a) => a.id === annotationId);
      if (current) baseVersions.set(annotationId, current.version);
      else baseVersions.delete(annotationId);
    },
    save(move) {
      const baseVersion = baseVersions.get(move.annotationId);
      baseVersions.delete(move.annotationId);
      const saving = saveAfter(inFlight.get(move.annotationId), move, baseVersion);
      inFlight.set(move.annotationId, saving);
      return saving.finally(() => {
        if (inFlight.get(move.annotationId) === saving) inFlight.delete(move.annotationId);
      });
    },
  };
}
