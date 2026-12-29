/** Handlers for the pointer events that drive one pin drag. */
export interface DragPointerHandlers {
  onMove(event: Event): void;
  /** The drag ends normally (pointer released anywhere in the window). */
  onUp(event: Event): void;
  /** The browser took the pointer away (touch scroll, alt-tab, pen leaving...) or the user pressed Escape: drop the drag, save nothing. */
  onCancel(event: Event): void;
}

/**
 * [B7] Wires one drag to the canvas and the window. Moves are heard on the window, like the release:
 * the canvas gets none while the pointer is over the popover, the floating controls or the sidebar. pointerup and pointercancel each end the drag
 * exactly once and detach every listener, so after a cancel a later pointerup (e.g. a click in the
 * sidebar) can never save the cancelled move. With `pointerId`, events of any other pointer (a second
 * finger) are ignored. Returns an idempotent detach for effect cleanup.
 *
 * Escape cancels the drag too. It is caught in the capture phase and stopped, because the workspace
 * listens for Escape on the window and would deselect the pin (#50).
 */
export function attachDragPointerListeners(element: EventTarget, win: EventTarget, handlers: DragPointerHandlers, pointerId?: number): () => void {
  let attached = true;
  const isActive = (event: Event) => attached && (pointerId === undefined || (event as PointerEvent).pointerId === pointerId);
  const detach = () => {
    if (!attached) return;
    attached = false;
    win.removeEventListener('pointermove', onMove);
    win.removeEventListener('pointerup', onUp);
    element.removeEventListener('pointercancel', onCancel);
    win.removeEventListener('pointercancel', onCancel);
    win.removeEventListener('keydown', onKeyDown, true);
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
  const onKeyDown = (event: Event) => {
    if (!attached || (event as KeyboardEvent).key !== 'Escape') return;
    consume(event);
    detach();
    swallowEscapeRepeats(win);
    handlers.onCancel(event);
  };
  win.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', onUp);
  element.addEventListener('pointercancel', onCancel);
  win.addEventListener('pointercancel', onCancel);
  win.addEventListener('keydown', onKeyDown, true);
  return detach;
}

function consume(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * While the Escape that cancelled a drag is still held, the browser keeps sending keydown (repeat).
 * Those must not reach the workspace either. Ends at keyup, or at the next new press if keyup was lost.
 */
function swallowEscapeRepeats(win: EventTarget): void {
  const stop = () => {
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('keyup', onKeyUp, true);
  };
  const onKeyDown = (event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    if ((event as KeyboardEvent).repeat) consume(event);
    else stop();
  };
  const onKeyUp = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape') stop();
  };
  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('keyup', onKeyUp, true);
}
