import type { AnnotationDomainSnapshot, CreateModelRevisionRequestDto } from '@spriter/shared';
import type { WorkspaceApiPort } from './workspace-ports.ts';

export interface CarryOverResult {
  importedCount: number;
  /** Pin of the source model -> its copy on the new model. */
  idMap: Map<string, string>;
}

/** Pins that still need work, so they are worth copying to the next revision of the model. */
export function isUnfinishedPin({ status }: Pick<AnnotationDomainSnapshot, 'status'>): boolean {
  return status === 'OPEN' || status === 'IN_PROGRESS';
}

/**
 * Copies the unfinished pins of one model to another, as new pins. The source model keeps its own.
 * Reads them from the API, because the pins on screen may be old or only partly loaded.
 */
export async function carryOverUnfinishedPins(
  api: Pick<WorkspaceApiPort, 'exportAnnotations' | 'importAnnotations'>,
  fromModelId: string, toModelId: string, isCancelled: () => boolean = () => false,
): Promise<CarryOverResult> {
  const idMap = new Map<string, string>();
  const exported = await api.exportAnnotations(fromModelId);
  const annotations = exported.annotations.filter(isUnfinishedPin);
  if (annotations.length === 0 || isCancelled()) return { importedCount: 0, idMap };
  const result = await api.importAnnotations(toModelId, {
    mode: 'CLONE_AS_NEW', payload: { ...exported, annotations },
  });
  // The copies have new IDs, but come back in the order in which they were sent.
  for (const [index, source] of annotations.entries()) {
    const copy = result.annotations[index];
    if (copy) idMap.set(source.id, copy.id);
  }
  return { importedCount: result.importedCount, idMap };
}

/**
 * The pins that a revision addresses, paired by index with the pins they were copied from.
 * Leaves out a chosen pin that has no copy, because someone closed or deleted it in the meantime.
 */
export function buildRevisionTargetIds(
  selectedSourceIds: Iterable<string>, idMap: ReadonlyMap<string, string>,
): Required<Pick<CreateModelRevisionRequestDto, 'addressedAnnotationIds' | 'sourceAnnotationIds'>> {
  const addressedAnnotationIds: string[] = [];
  const sourceAnnotationIds: string[] = [];
  for (const sourceId of selectedSourceIds) {
    const copyId = idMap.get(sourceId);
    if (copyId === undefined) continue;
    addressedAnnotationIds.push(copyId);
    sourceAnnotationIds.push(sourceId);
  }
  return { addressedAnnotationIds, sourceAnnotationIds };
}
