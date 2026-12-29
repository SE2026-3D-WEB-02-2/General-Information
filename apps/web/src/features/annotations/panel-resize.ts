export const sidebarWidthLimits = { min: 340, max: 680, initial: 448 } as const;

const minDetailsHeight = 180;
/** Kept free for the splitter and the smallest useful pin list. */
const reservedListHeight = 120;
/** Must match the fallback of --details-height in collaboration.css. */
const defaultDetailsShare = 0.56;
const keyboardStep = 24;

/** The minimum wins when there is not enough room for it. */
export function clampSize(size: number, min: number, max: number): number {
  return Math.round(Math.max(min, Math.min(size, max)));
}

/** Heights the pin details can take in a sidebar whose top part (filters and notices) has a fixed height. */
export function detailsHeightLimits(sidebarHeight: number, fixedHeight: number): { min: number; max: number; initial: number } {
  const min = minDetailsHeight;
  const max = Math.max(min, Math.floor(sidebarHeight - fixedHeight - reservedListHeight));
  return { min, max, initial: clampSize(sidebarHeight * defaultDetailsShare, min, max) };
}

/** Whether a height set by the user is nearer to the largest one than to the default. `null` is the default height. */
export function isTallDetails(height: number | null, { initial, max }: { initial: number; max: number }): boolean {
  return height !== null && height > (initial + max) / 2;
}

export type ResizeAxis = 'width' | 'height';

/** Size asked for by a key on a splitter placed before its panel, or undefined for any other key. */
export function resizeByKey(
  { key, altKey, ctrlKey, metaKey }: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  axis: ResizeAxis, size: number, min: number, max: number,
): number | 'reset' | undefined {
  if (altKey || ctrlKey || metaKey) return;
  switch (key) {
    case axis === 'width' ? 'ArrowLeft' : 'ArrowUp': return clampSize(size + keyboardStep, min, max);
    case axis === 'width' ? 'ArrowRight' : 'ArrowDown': return clampSize(size - keyboardStep, min, max);
    case 'Home': return min;
    case 'End': return max;
    case 'Enter':
    case '0': return 'reset';
    default: return;
  }
}

/**
 * Follows one pointer until it is released, also outside the element it started on.
 * `onMove` gets the distance towards the left (width) or the top (height), which is how much the panel grows.
 */
export function trackResizeDrag(
  start: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>,
  axis: ResizeAxis, onMove: (growth: number) => void, onEnd: () => void,
): () => void {
  const { style } = document.body;
  const previousUserSelect = style.userSelect;
  style.userSelect = 'none';

  function move(event: PointerEvent) {
    if (event.pointerId !== start.pointerId) return;
    onMove(axis === 'width' ? start.clientX - event.clientX : start.clientY - event.clientY);
  }
  function end(event: PointerEvent) {
    if (event.pointerId === start.pointerId) stop();
  }
  function stop() {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    style.userSelect = previousUserSelect;
    onEnd();
  }
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  return stop;
}
