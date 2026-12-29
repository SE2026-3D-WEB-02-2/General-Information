import { type AnnotationDomainSnapshot, type ModelRevisionSummaryDto, filterRevisionsForAnnotation } from '@spriter/shared';

/** Newest revision that addresses this pin in particular. Expects the newest revision first, as the API lists them. */
export function latestTargetedRevision(
  revisions: readonly ModelRevisionSummaryDto[], pin: Pick<AnnotationDomainSnapshot, 'id' | 'modelId' | 'status'>,
): ModelRevisionSummaryDto | undefined {
  return filterRevisionsForAnnotation(revisions, pin).find((item) => item.scope === 'ANNOTATIONS');
}

/** Scope of a revision, as shown on a pin that it concerns. */
export function revisionScopeLabel({ scope, addressedAnnotationIds }: ModelRevisionSummaryDto): string {
  if (scope === 'GLOBAL') return 'Cập nhật chung';
  return addressedAnnotationIds.length > 1 ? `Cập nhật cho ${addressedAnnotationIds.length} góp ý` : 'Cập nhật cho góp ý này';
}

/** Tells the uploader what the new revision covers. */
export function revisionNotice(
  { revisionNumber, scope, addressedAnnotationIds }: ModelRevisionSummaryDto, carriedOverCount: number,
): string {
  const covers = scope === 'GLOBAL' ? 'cập nhật chung (Global)' : `cập nhật cho ${addressedAnnotationIds.length} góp ý`;
  const carriedOver = carriedOverCount > 0 ? ` Đã chuyển tiếp ${carriedOverCount} pin chưa đóng.` : '';
  return `Rev #${revisionNumber} đã sẵn sàng: ${covers}.${carriedOver}`;
}
