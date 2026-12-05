import type { ViewportPinMarker } from './bridge.ts';

export interface PinDiff {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: string[];
  /** Next pin map. Unchanged pins keep the previous object reference. */
  byId: Map<string, ViewportPinMarker>;
  /** Pins in the order received, reusing previous objects where unchanged. */
  ordered: ViewportPinMarker[];
}

function sameVec(a: readonly number[], b: readonly number[]): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function samePin(a: ViewportPinMarker, b: ViewportPinMarker): boolean {
  return a.status === b.status && a.selected === b.selected && sameVec(a.position, b.position) && sameVec(a.normal, b.normal);
}

/**
 * Compares the previous pin set with a new setPins() payload. The workspace store sends a fresh
 * array of fresh objects on every change, so identity alone cannot tell what changed.
 */
export function diffPins(previous: ReadonlyMap<string, ViewportPinMarker>, next: ReadonlyArray<ViewportPinMarker>): PinDiff {
  const byId = new Map<string, ViewportPinMarker>();
  const ordered: ViewportPinMarker[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];

  for (const incoming of next) {
    const before = previous.get(incoming.id);
    let kept: ViewportPinMarker;
    if (!before) {
      added.push(incoming.id);
      kept = { ...incoming, position: [...incoming.position], normal: [...incoming.normal] };
    } else if (samePin(before, incoming)) {
      unchanged.push(incoming.id);
      kept = before;
    } else {
      updated.push(incoming.id);
      kept = { ...incoming, position: [...incoming.position], normal: [...incoming.normal] };
    }
    byId.set(incoming.id, kept);
    ordered.push(kept);
  }

  const removed = [...previous.keys()].filter((id) => !byId.has(id));
  return { added, updated, removed, unchanged, byId, ordered };
}
