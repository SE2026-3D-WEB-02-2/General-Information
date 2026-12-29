import type { AnnotationWorkspaceStore } from '../../app/annotation-store.ts';
import type { WorkspaceApiPort } from './workspace-ports.ts';

/** Largest page the API returns. */
const PAGE_SIZE = 200;

/** Loads every pin of a model and shows each page as soon as it arrives. */
export async function loadModelAnnotations({ api, store, modelId, removedIds, isCancelled }: {
  api: Pick<WorkspaceApiPort, 'listAnnotations'>;
  store: Pick<AnnotationWorkspaceStore, 'upsertMany'>;
  modelId: string;
  /** Pins deleted since this load started: a page read before the deletion must not restore them. */
  removedIds: ReadonlySet<string>;
  isCancelled: () => boolean;
}): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await api.listAnnotations(modelId, { cursor, limit: PAGE_SIZE });
    if (isCancelled()) return;
    store.upsertMany(page.items.filter((item) => !removedIds.has(item.id)));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}
