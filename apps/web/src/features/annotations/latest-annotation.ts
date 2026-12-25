import type { AnnotationDomainSnapshot } from '@spriter/shared';
import type { WorkspaceApiPort } from './workspace-ports.ts';

/** Read a fresh snapshot even when the realtime connection is behind. */
export async function fetchLatestAnnotation(
  api: Pick<WorkspaceApiPort, 'listAnnotations'>,
  known: Pick<AnnotationDomainSnapshot, 'id' | 'modelId' | 'updatedAt'>,
  signal: AbortSignal,
): Promise<AnnotationDomainSnapshot | undefined> {
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await api.listAnnotations(known.modelId, { cursor, limit: 50, updatedAfter: known.updatedAt });
    signal.throwIfAborted();
    const annotation = page.items.find((item) => item.id === known.id && item.modelId === known.modelId);
    if (annotation) return annotation;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return undefined;
}
