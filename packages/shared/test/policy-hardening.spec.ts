import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AnnotationStatus,
  evaluateAnnotationMutation,
  filterRevisionsForAnnotation,
  isValidIsoTimestamp,
  type ListModelsResponseDto,
  type ModelRevisionSummaryDto,
  validateExportPayload,
  validateUnitNormal,
  type Vec3,
} from '../src/index.ts';

const current = {
  status: 'OPEN' as AnnotationStatus,
  comments: [],
  position: [1, 2, 3] as Vec3,
  normal: [0, 1, 0] as Vec3,
};

function exportWith(item: Record<string, unknown>) {
  return {
    schemaVersion: '1.0',
    annotations: [
      {
        id: 'ann-1',
        modelId: 'model-1',
        authorId: 'user-1',
        status: 'OPEN',
        version: 1,
        position: [1, 2, 3],
        normal: [0, 1, 0],
        cameraState: { position: [2, 3, 4], target: [1, 2, 3] },
        comments: [],
        updatedAt: '2026-10-25T00:00:00.000Z',
        ...item,
      },
    ],
  };
}

function comment(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cmt-1',
    authorId: 'user-1',
    content: 'A comment with more than ten characters.',
    createdAt: '2026-10-25T00:00:00.000Z',
    ...overrides,
  };
}

function reasonsOf(payload: unknown): string[] {
  const result = validateExportPayload(payload);
  return result.valid ? [] : result.itemErrors.map((e) => e.reasonCode);
}

describe('@spriter/shared — policy & import payload hardening', () => {
  it('validateUnitNormal rejects tuples that only look like unit vectors after coercion', () => {
    for (const bad of [
      [null, true, '0'],
      ['0', '1', '0'],
      [0, true, 0],
      [0, 1, null],
      [Number.NaN, 1, 0],
      [Number.POSITIVE_INFINITY, 0, 0],
      [0, 1],
      null,
      undefined,
    ]) {
      assert.equal(validateUnitNormal(bad as unknown as Vec3), false, JSON.stringify(bad));
    }
    assert.equal(validateUnitNormal([0, 1, 0]), true);
    assert.equal(validateUnitNormal([0.6, 0, 0.8]), true);
  });

  it('evaluateAnnotationMutation rejects malformed positions with INVALID_POSITION_VECTOR', () => {
    for (const position of [null, 'abc', [1, 2], [1, 2, '3'], [1, 2, Number.NaN]]) {
      const result = evaluateAnnotationMutation(current, { position: position as unknown as Vec3 });
      assert.deepEqual([result.allowed, result.reasonCode], [false, 'INVALID_POSITION_VECTOR']);
    }
    assert.equal(evaluateAnnotationMutation(current, { position: [4, 5, 6] }).allowed, true);
  });

  it('evaluateAnnotationMutation rejects a null normal instead of treating it as absent', () => {
    const result = evaluateAnnotationMutation(current, { normal: null as unknown as Vec3 });
    assert.equal(result.reasonCode, 'INVALID_UNIT_NORMAL_VECTOR');
  });

  it('evaluateAnnotationMutation rejects falsy and unknown statuses but accepts undefined', () => {
    for (const status of ['', null, 0, 'DELETED']) {
      const result = evaluateAnnotationMutation(current, { status: status as AnnotationStatus });
      assert.deepEqual([result.allowed, result.reasonCode], [false, 'INVALID_STATE_TRANSITION']);
    }
    assert.equal(evaluateAnnotationMutation(current, { status: undefined }).allowed, true);
  });

  it('validateExportPayload requires a >= 10 char comment for RESOLVED and ARCHIVED only', () => {
    for (const status of ['RESOLVED', 'ARCHIVED']) {
      assert.deepEqual(reasonsOf(exportWith({ status })), ['MISSING_RESOLUTION_COMMENT']);
      assert.deepEqual(
        reasonsOf(exportWith({ status, comments: [comment({ content: '  short    ' })] })),
        ['MISSING_RESOLUTION_COMMENT'],
      );
      assert.deepEqual(reasonsOf(exportWith({ status, comments: [comment()] })), []);
    }
    assert.deepEqual(reasonsOf(exportWith({ status: 'IN_PROGRESS' })), []);
  });

  it('validateExportPayload rejects blank comments and invalid timestamps', () => {
    for (const item of [
      { comments: [comment({ content: '' })] },
      { comments: [comment({ content: ' \n\t ' })] },
      { comments: [comment({ createdAt: 'yesterday' })] },
      { comments: [comment({ createdAt: 'foo 1' })] },
      { createdAt: 'not-a-date' },
      { createdAt: null },
      { updatedAt: '2026-13-40T00:00:00.000Z' },
      { updatedAt: 1_761_350_400_000 },
    ]) {
      assert.deepEqual(reasonsOf(exportWith(item)), ['INVALID_SCHEMA'], JSON.stringify(item));
    }
    assert.deepEqual(reasonsOf(exportWith({ createdAt: undefined, updatedAt: undefined })), []);
    assert.deepEqual(reasonsOf(exportWith({ createdAt: '2026-10-25T07:00:00+07:00' })), []);
  });

  it('isValidIsoTimestamp rejects free text that Date.parse accepts', () => {
    assert.equal(Number.isNaN(Date.parse('foo 1')), false, 'guards why Date.parse is not enough');
    assert.equal(isValidIsoTimestamp('foo 1'), false);
    assert.equal(isValidIsoTimestamp(''), false);
    assert.equal(isValidIsoTimestamp('2026-10-25'), true);
    assert.equal(isValidIsoTimestamp('2026-10-25T00:00:00Z'), true);
  });

  it('exports ListModelsResponseDto', () => {
    const response: ListModelsResponseDto = { items: [] };
    assert.deepEqual(response.items, []);
  });
});

describe('@spriter/shared — filterRevisionsForAnnotation', () => {
  const revision = (id: string, overrides: Partial<ModelRevisionSummaryDto> = {}): ModelRevisionSummaryDto => ({
    id,
    modelId: 'model-1',
    revisionNumber: 2,
    scope: 'GLOBAL',
    summary: 'Updated geometry',
    authorId: 'user-1',
    addressedAnnotationIds: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  });
  const revisions = [
    revision('multi', { scope: 'ANNOTATIONS', addressedAnnotationIds: ['ann-1', 'ann-2'] }),
    revision('global'),
    revision('single', { scope: 'ANNOTATIONS', addressedAnnotationIds: ['ann-1'] }),
    revision('other-global', { modelId: 'model-2' }),
    revision('other-pin', { modelId: 'model-2', scope: 'ANNOTATIONS', addressedAnnotationIds: ['ann-1'] }),
  ];
  const idsFor = (id: string, status: AnnotationStatus = 'OPEN', modelId = 'model-1') =>
    filterRevisionsForAnnotation(revisions, { id, modelId, status }).map((r) => r.id);

  it('shows GLOBAL revisions everywhere and ANNOTATIONS revisions only on the pins they address', () => {
    for (const status of ['OPEN', 'IN_PROGRESS', 'RESOLVED'] as const) {
      assert.deepEqual(idsFor('ann-1', status), ['multi', 'global', 'single'], status);
      assert.deepEqual(idsFor('ann-2', status), ['multi', 'global'], status);
      assert.deepEqual(idsFor('ann-3', status), ['global'], status);
    }
  });

  it('shows nothing on ARCHIVED annotations, even when they are addressed', () => {
    assert.deepEqual(idsFor('ann-1', 'ARCHIVED'), []);
    assert.deepEqual(idsFor('ann-3', 'ARCHIVED'), []);
  });

  it('ignores revisions of other models', () => {
    assert.deepEqual(idsFor('ann-1', 'OPEN', 'model-2'), ['other-global', 'other-pin']);
    assert.deepEqual(idsFor('ann-1', 'OPEN', 'model-3'), []);
  });
});
