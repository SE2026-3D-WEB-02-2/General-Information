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
 * sidebar) can never save the cancelled move. With `pointerId`, events of any other pointer (a second
 * finger) are ignored. Returns an idempotent detach for effect cleanup.
 */
export function attachDragPointerListeners(element: EventTarget, win: EventTarget, handlers: DragPointerHandlers, pointerId?: number): () => void {
  let attached = true;
  const isActive = (event: Event) => attached && (pointerId === undefined || (event as PointerEvent).pointerId === pointerId);
  const detach = () => {
    if (!attached) return;
    attached = false;
    element.removeEventListener('pointermove', onMove);
    win.removeEventListener('pointerup', onUp);
    element.removeEventListener('pointercancel', onCancel);
    win.removeEventListener('pointercancel', onCancel);
  };
  const onMove = (event: Event) => {
    if (isActive(event)) handlers.onMove(event);
  };
  const onUp = (event: Event) => {
    if (!isActive(event)) return;
    detach();
    handlers.onUp(event);
  };
  const onCancel = (event: Event) => {
    if (!isActive(event)) return;
    detach();
    handlers.onCancel(event);
  };
  element.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', onUp);
  element.addEventListener('pointercancel', onCancel);
  win.addEventListener('pointercancel', onCancel);
  return detach;
}
