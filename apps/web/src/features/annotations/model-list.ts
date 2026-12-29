import type { ModelSummaryDto } from '@spriter/shared';

/** Adds models to the list, replacing the ones with the same ID. Only models that can be opened are kept. */
export function mergeModels(current: readonly ModelSummaryDto[], incoming: readonly ModelSummaryDto[]): ModelSummaryDto[] {
  const byId = new Map(current.map((model) => [model.id, model]));
  for (const model of incoming) byId.set(model.id, model);
  return Array.from(byId.values()).filter((model) => model.status === 'READY');
}

/** There is another model to open: also when the only one available is not the active one. */
export function needsModelSwitcher(available: readonly ModelSummaryDto[], activeModelId: string): boolean {
  return available.length > 1 || available.some((model) => model.id !== activeModelId);
}
