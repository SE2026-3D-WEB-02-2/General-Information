import {
  type InternalDbModelRevisionRecord,
  type ModelRevisionRepositoryPort,
} from '../domain/ports.ts';

export class InMemoryModelRevisionRepository implements ModelRevisionRepositoryPort {
  private readonly records: InternalDbModelRevisionRecord[] = [];

  public async listByModel(modelId: string): Promise<InternalDbModelRevisionRecord[]> {
    return structuredClone(this.records.filter((r) => r.model_id === modelId)).sort(
      (a, b) =>
        Date.parse(b.created_at) - Date.parse(a.created_at) ||
        b.revision_number - a.revision_number ||
        (a.id < b.id ? -1 : 1),
    );
  }

  public async getMaxRevisionNumber(modelIds: readonly string[]): Promise<number> {
    return this.records.reduce(
      (max, r) => (modelIds.includes(r.model_id) ? Math.max(max, r.revision_number) : max),
      0,
    );
  }

  public async save(record: InternalDbModelRevisionRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }
}
