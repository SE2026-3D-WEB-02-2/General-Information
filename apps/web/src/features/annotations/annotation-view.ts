import type { AnnotationDomainSnapshot, AnnotationStatus } from '@spriter/shared';

export const statusLabels: Record<AnnotationStatus, string> = {
  OPEN: 'Đang mở', IN_PROGRESS: 'Đang xử lý', RESOLVED: 'Đã giải quyết', ARCHIVED: 'Lưu trữ',
};

export function countAnnotationsByStatus(items: readonly AnnotationDomainSnapshot[]): Record<AnnotationStatus, number> {
  const counts: Record<AnnotationStatus, number> = { OPEN: 0, IN_PROGRESS: 0, RESOLVED: 0, ARCHIVED: 0 };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

export function nextVisibleAnnotationId(
  items: readonly AnnotationDomainSnapshot[], selectedId: string | null, direction: -1 | 1,
): string | null {
  if (items.length === 0) return null;
  const index = items.findIndex((item) => item.id === selectedId);
  if (index < 0) return direction === 1 ? items[0]!.id : items[items.length - 1]!.id;
  return items[(index + direction + items.length) % items.length]!.id;
}

export function annotationTitle(item: AnnotationDomainSnapshot): string {
  const first = item.comments[0]?.content.trim();
  if (first) return first.length > 48 ? `${first.slice(0, 48)}…` : first;
  return item.meshName || `Pin ${item.id.slice(0, 8)}`;
}

export function matchesAnnotationQuery(item: AnnotationDomainSnapshot, query: string): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase('vi-VN');
  if (!normalizedQuery) return true;
  const searchable = [
    annotationTitle(item), item.meshName ?? '', item.authorName ?? '',
    ...item.comments.map((comment) => comment.content),
  ].join(' ').toLocaleLowerCase('vi-VN');
  return searchable.includes(normalizedQuery);
}

export function displayName(name: string | undefined, id: string): string {
  return name?.trim() || id;
}

/** Name without trailing tags: "Hồ Trọng Hiếu (Collab UI)" -> "Hồ Trọng Hiếu". */
export function shortDisplayName(name: string): string {
  const trimmed = name.normalize('NFC').trim();
  return trimmed.replace(/(?:\([^()]*\)\s*)+$/, '').trim() || trimmed;
}

/** First letters of the last two words (Vietnamese given name comes last), or two letters of a single word. */
export function initials(name: string): string {
  const words = shortDisplayName(name).split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+/u, ''))
    .filter(Boolean);
  const letters = words.length === 1
    ? Array.from(words[0]!).slice(0, 2)
    : words.slice(-2).map((word) => Array.from(word)[0]!);
  return letters.join('').toLocaleUpperCase('vi-VN') || '?';
}

const avatarTones = ['mint', 'violet', 'peach', 'sky'] as const;
export type AvatarTone = (typeof avatarTones)[number];

/** The same person always gets the same colour, with or without the tag after the name. */
export function avatarTone(name: string): AvatarTone {
  // FNV-1a. The upper bits are used because the lowest bits alone put similar names on one colour.
  let hash = 0x811c9dc5;
  for (const char of shortDisplayName(name)) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return avatarTones[(hash >>> 16) % avatarTones.length]!;
}

export function formatDate(value: string | undefined): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
}

export function workspaceShortcut(
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  { editing, listFocused, placingPin }: { editing: boolean; listFocused: boolean; placingPin: boolean },
): 'place' | 'cancel' | 'next' | 'previous' | 'toggle-sidebar' | undefined {
  if (editing || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key.toLowerCase()) {
    case 'n': return 'place';
    case 'escape': return 'cancel';
    case 'arrowdown': return listFocused && !placingPin ? 'next' : undefined;
    case 'arrowup': return listFocused && !placingPin ? 'previous' : undefined;
    case 'j': return placingPin ? undefined : 'next';
    case 'k': return placingPin ? undefined : 'previous';
    case 'b': return placingPin ? undefined : 'toggle-sidebar';
    default: return;
  }
}

export function annotationListMessage(
  loading: boolean, error: string, total: number, visible: number,
): { kind: 'loading' | 'error' | 'empty'; text: string } | null {
  if (loading) return { kind: 'loading', text: 'Đang tải danh sách pin…' };
  if (error) return { kind: 'error', text: `Không thể tải danh sách pin. ${error}` };
  if (total === 0) return { kind: 'empty', text: 'Mô hình này chưa có pin.' };
  if (visible === 0) return { kind: 'empty', text: 'Không có pin phù hợp với bộ lọc hoặc từ khóa.' };
  return null;
}

export type FloatingCardPlacement = 'right' | 'left' | 'top' | 'bottom';

/**
 * Places a floating card next to a pin, without covering the pin, and keeps it inside the container margins.
 * Uses the first preferred side with enough room, or the side with the most room when none has enough.
 */
export function computeFloatingCardPosition(
  anchor: { x: number; y: number },
  container: { width: number; height: number },
  card: { width: number; height: number },
  { top: marginTop = 12, bottom: marginBottom = 12, side = 12 }: { top?: number; bottom?: number; side?: number } = {},
  { gap = 18, prefer = ['right', 'left', 'top', 'bottom'] }: {
    gap?: number; prefer?: readonly FloatingCardPlacement[];
  } = {},
): { left: number; top: number; placement: FloatingCardPlacement } {
  const spareRoom: Record<FloatingCardPlacement, number> = {
    right: container.width - side - (anchor.x + gap + card.width),
    left: anchor.x - gap - card.width - side,
    top: anchor.y - gap - card.height - marginTop,
    bottom: container.height - marginBottom - (anchor.y + gap + card.height),
  };
  const placement = prefer.find((option) => spareRoom[option] >= 0) ??
    prefer.reduce((best, option) => spareRoom[option] > spareRoom[best] ? option : best);

  const left = placement === 'right' ? anchor.x + gap
    : placement === 'left' ? anchor.x - gap - card.width
      : anchor.x - card.width / 2;
  const top = placement === 'top' ? anchor.y - gap - card.height
    : placement === 'bottom' ? anchor.y + gap
      : anchor.y - card.height / 2;
  // The start margin wins when the card is larger than the container.
  const clamp = (value: number, start: number, end: number) => Math.max(start, Math.min(Math.round(value), end));
  return {
    left: clamp(left, side, container.width - card.width - side),
    top: clamp(top, marginTop, container.height - card.height - marginBottom),
    placement,
  };
}
