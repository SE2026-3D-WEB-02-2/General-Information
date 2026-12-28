import { type ImportItemError } from '@spriter/shared';
import { type InternalDbAnnotationRecord } from '../domain/ports.ts';

/**
 * Comment-id rules shared by both repositories so an import accepted in memory is also accepted by
 * PostgreSQL. Ids compare case-insensitively because PostgreSQL UUID keys do.
 */

/** A repeated comment id maps to one stored row, so one of the two comments would silently disappear. */
export function findDuplicateCommentErrors(
  records: readonly InternalDbAnnotationRecord[],
): ImportItemError[] {
  const seen = new Set<string>();
  const errors: ImportItemError[] = [];
  for (const [index, r] of records.entries()) {
    for (const c of r.comments) {
      const commentId = c.id.toLowerCase();
      if (seen.has(commentId)) {
        errors.push({
          index,
          annotationId: r.id,
          reasonCode: 'DUPLICATE_COMMENT_ID',
          message: `Comment id "${c.id}" appears more than once in the import file.`,
        });
      }
      seen.add(commentId);
    }
  }
  return errors;
}

export function foreignCommentError(
  index: number,
  annotationId: string,
  commentId: string,
): ImportItemError {
  return {
    index,
    annotationId,
    reasonCode: 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION',
    message: `Comment id "${commentId}" already belongs to another annotation and cannot be imported here.`,
  };
}

/** `ownerByCommentId` maps lowercased comment ids to the lowercased id of the annotation storing them. */
export function findForeignCommentErrors(
  records: readonly InternalDbAnnotationRecord[],
  ownerByCommentId: ReadonlyMap<string, string>,
): ImportItemError[] {
  const errors: ImportItemError[] = [];
  for (const [index, r] of records.entries()) {
    for (const c of r.comments) {
      const owner = ownerByCommentId.get(c.id.toLowerCase());
      if (owner !== undefined && owner !== r.id.toLowerCase()) {
        errors.push(foreignCommentError(index, r.id, c.id));
      }
    }
  }
  return errors;
}
