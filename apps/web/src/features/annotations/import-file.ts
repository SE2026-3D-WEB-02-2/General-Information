import { type ExportFileV1, type ImportItemError, validateExportPayload } from '@spriter/shared';

type ImportFile = { payload: ExportFileV1; itemErrors?: undefined } | { payload?: undefined; itemErrors: ImportItemError[] };

/** Reads a file chosen by the user. Throws when it is not an export file, returns the bad pins when only those are wrong. */
export function parseImportFile(text: string): ImportFile {
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { throw new Error('File không phải JSON hợp lệ.'); }
  if (!isExportFile(payload)) throw new Error('File JSON không đúng cấu trúc ExportFileV1.');
  const check = validateExportPayload(payload);
  return check.valid ? { payload } : { itemErrors: check.itemErrors };
}

/** Checks the envelope only; validateExportPayload checks the pins. */
function isExportFile(payload: unknown): payload is ExportFileV1 {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const { schemaVersion, annotations, modelMeta } = payload as Partial<ExportFileV1>;
  return schemaVersion === '1.0' && Array.isArray(annotations) && Boolean(modelMeta?.fileHash);
}

/** A negative index means that the whole file is wrong, not one pin. */
export function importErrorText(item: Pick<ImportItemError, 'index' | 'message'>): string {
  return item.index < 0 ? `Lỗi cấu trúc: ${item.message}` : `Dòng ${item.index + 1}: ${item.message}`;
}
