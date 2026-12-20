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

export function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(-2).map((part) => part[0]?.toUpperCase()).join('') || '?';
}

export function formatDate(value: string | undefined): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
}

export function workspaceShortcut(
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  { editing, listFocused, placingPin }: { editing: boolean; listFocused: boolean; placingPin: boolean },
): 'place' | 'cancel' | 'next' | 'previous' | undefined {
  if (editing || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key.toLowerCase()) {
    case 'n': return 'place';
    case 'escape': return 'cancel';
    case 'arrowdown': return listFocused && !placingPin ? 'next' : undefined;
    case 'arrowup': return listFocused && !placingPin ? 'previous' : undefined;
    case 'j': return placingPin ? undefined : 'next';
    case 'k': return placingPin ? undefined : 'previous';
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
