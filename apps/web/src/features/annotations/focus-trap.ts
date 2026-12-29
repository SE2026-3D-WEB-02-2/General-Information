/**
 * The control that Tab must move to so that focus stays in a dialog, or undefined when the browser's own move is right.
 * `active` is not one of the controls after a click on plain text, or when the focused button was just disabled.
 */
export function trappedFocusTarget<T>(controls: readonly T[], active: T | null, backwards: boolean): T | undefined {
  const index = active === null ? -1 : controls.indexOf(active);
  if (backwards) return index <= 0 ? controls.at(-1) : undefined;
  return index < 0 || index === controls.length - 1 ? controls[0] : undefined;
}
