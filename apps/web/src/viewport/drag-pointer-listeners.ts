/** Handlers for the pointer events that drive one pin drag. */
export interface DragPointerHandlers {
  onMove(event: Event): void;
  /** The drag ends normally (pointer released anywhere in the window). */
  onUp(event: Event): void;
  /** The browser took the pointer away (touch scroll, alt-tab, pen leaving...): drop the drag, save nothing. */
  onCancel(event: Event): void;
}

/**
 * [B7] Wires one drag to the canvas and the window. pointerup and pointercancel each end the drag
 * exactly once and detach every listener, so after a cancel a later pointerup (e.g. a click in the
 * sidebar) can never save the cancelled move. Returns an idempotent detach for effect cleanup.
 */
export function attachDragPointerListeners(element: EventTarget, win: EventTarget, handlers: DragPointerHandlers): () => void {
  let attached = true;
  const detach = () => {
    if (!attached) return;
    attached = false;
    element.removeEventListener('pointermove', onMove);
    win.removeEventListener('pointerup', onUp);
    element.removeEventListener('pointercancel', onCancel);
    win.removeEventListener('pointercancel', onCancel);
  };
  const onMove = (event: Event) => {
    if (attached) handlers.onMove(event);
  };
  const onUp = (event: Event) => {
    if (!attached) return;
    detach();
    handlers.onUp(event);
  };
  const onCancel = (event: Event) => {
    if (!attached) return;
    detach();
    handlers.onCancel(event);
  };
  element.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', onUp);
  element.addEventListener('pointercancel', onCancel);
  win.addEventListener('pointercancel', onCancel);
  return detach;
}
