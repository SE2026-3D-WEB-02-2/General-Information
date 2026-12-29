import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it, type TestContext } from 'node:test';
import type { ExportFileV1, ServerRealtimeEvent } from '@spriter/shared';
import { SpriterApiApplication } from '../src/http/app-router.ts';
import { InMemoryAnnotationRepository } from '../src/modules/annotations/adapters/in-memory.repository.ts';
import { OperationalLogPurgeWorker } from '../src/modules/annotations/adapters/log-purge.worker.ts';
import type { AnnotationService } from '../src/modules/annotations/domain/annotation.service.ts';
import type { InternalDbAnnotationRecord } from '../src/modules/annotations/domain/ports.ts';
import { InMemoryUserRepository } from '../src/modules/auth/adapters/in-memory-user.repository.ts';
import { S3CompatiblePresignerAdapter } from '../src/modules/models/adapters/s3-presigned-storage.adapter.ts';
import { startSpriterHttpServer } from '../src/server.ts';

const MODEL_ID = 'model-gltf-01';
const MODEL_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const LEAD_ID = 'user-lead-nekover2';
const HIEU_ID = 'user-ui-hieu';
const LONG = 'Comment long enough to resolve.';
const T0 = '2026-12-20T00:00:00.000Z';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

async function setup(app = new SpriterApiApplication()) {
  const login = async (email: string, password: string) => {
    const res = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email, password },
    });
    assert.equal(res.statusCode, 200);
    return `Bearer ${(res.body as any).accessToken}`;
  };
  const lead = await login('lead@spriter.local', 'SpriterLead#2026');
  const hieu = await login('hieu@spriter.local', 'SpriterUI#2026');
  const call = async (
    method: Method,
    path: string,
    options: { as?: string; body?: unknown; query?: Record<string, string> } = {},
  ) => {
    const res = await app.handleRequest({
      method,
      path,
      query: options.query,
      headers: { authorization: options.as ?? lead },
      body: options.body,
    });
    return { statusCode: res.statusCode, body: res.body as any };
  };
  return { app, lead, hieu, call };
}

function pin(overrides: Partial<InternalDbAnnotationRecord> = {}): InternalDbAnnotationRecord {
  return {
    id: 'ann-1',
    model_id: MODEL_ID,
    author_id: HIEU_ID,
    status: 'OPEN',
    version: 1,
    position: [1, 0, 0],
    normal: [0, 1, 0],
    camera_state: { position: [2, 2, 2], target: [1, 0, 0] },
    comments: [],
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

function storedComment(id: string, authorId: string, minute = 0, content = LONG) {
  return { id, annotationId: 'ann-1', authorId, content, createdAt: `2026-12-20T00:0${minute}:00.000Z` };
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ann-1',
    modelId: MODEL_ID,
    authorId: HIEU_ID,
    status: 'OPEN',
    version: 1,
    position: [1, 0, 0],
    normal: [0, 1, 0],
    cameraState: { position: [2, 2, 2], target: [1, 0, 0] },
    comments: [],
    updatedAt: T0,
    ...overrides,
  };
}

function importBody(annotations: unknown[]) {
  return {
    mode: 'STRICT',
    payload: {
      schemaVersion: '1.0',
      exportedAt: T0,
      modelMeta: { name: 'turbine_housing_v1.glb', fileHash: MODEL_HASH },
      annotations: annotations as ExportFileV1['annotations'],
    },
  };
}

const IMPORT_PATH = `/api/v1/models/${MODEL_ID}/import`;
const LIST_PATH = `/api/v1/models/${MODEL_ID}/annotations`;

const itemErrorsOf = (res: { statusCode: number; body: any }) => {
  assert.deepEqual([res.statusCode, res.body.errorCode], [422, 'IMPORT_VALIDATION_FAILED']);
  return res.body.itemErrors.map((e: any) => [e.index, e.annotationId, e.reasonCode]);
};

describe('@spriter/api — PATCH input validation', () => {
  it('rejects malformed fields without writing, auditing or broadcasting anything', async () => {
    const { app, call } = await setup();
    app.annotationRepo.seedRecord(pin());
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ position: [1, 2] }, 400, 'VALIDATION_FAILED'],
      [{ position: null }, 400, 'VALIDATION_FAILED'],
      [{ position: ['1', '2', '3'] }, 400, 'VALIDATION_FAILED'],
      [{ cameraState: null }, 400, 'VALIDATION_FAILED'],
      [{ cameraState: {} }, 400, 'VALIDATION_FAILED'],
      [{ cameraState: 'front' }, 400, 'VALIDATION_FAILED'],
      [{ cameraState: { position: [1, 2, 3], target: [1, null, 3] } }, 400, 'VALIDATION_FAILED'],
      [{ status: '' }, 400, 'VALIDATION_FAILED'],
      [{ status: null }, 400, 'VALIDATION_FAILED'],
      [{ status: 'toString' }, 400, 'VALIDATION_FAILED'],
      [{ status: ['OPEN'] }, 400, 'VALIDATION_FAILED'],
      [{ normal: ['0', '1', '0'] }, 422, 'INVALID_UNIT_NORMAL_VECTOR'],
      [{ normal: null }, 422, 'INVALID_UNIT_NORMAL_VECTOR'],
    ];
    for (const [patch, statusCode, errorCode] of cases) {
      const res = await call('PATCH', '/api/v1/annotations/ann-1', {
        body: { expectedVersion: 1, ...patch },
      });
      assert.deepEqual([res.statusCode, res.body.errorCode], [statusCode, errorCode], JSON.stringify(patch));
    }
    assert.deepEqual(await app.annotationRepo.findById('ann-1'), pin());
    assert.equal(app.publishedEvents.length, 0);
    assert.ok(app.annotationRepo.getAuditLogs().every((l) => l.outcome === 'INVARIANT_VIOLATION'));
  });

  it('stores only position and target from a valid cameraState', async () => {
    const { app, call } = await setup();
    app.annotationRepo.seedRecord(pin());
    const res = await call('PATCH', '/api/v1/annotations/ann-1', {
      body: { expectedVersion: 1, cameraState: { position: [9, 9, 9], target: [0, 0, 0], junk: 'x' } },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual((await app.annotationRepo.findById('ann-1'))?.camera_state, {
      position: [9, 9, 9],
      target: [0, 0, 0],
    });
  });
});

describe('@spriter/api — OperationalLogPurgeWorker', () => {
  it('the purge endpoint returns retentionDays', async () => {
    const { call } = await setup();
    const res = await call('POST', '/api/v1/internal/audit-logs/purge');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body).sort(), [
      'executedAt',
      'purgedCount',
      'retentionDays',
      'totalPurgedLifetime',
    ]);
    assert.equal(res.body.retentionDays, 7);
  });

  it('logs a failing scheduled purge, keeps ticking and never overlaps runs', async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const logged = t.mock.method(console, 'error', () => {});
    const pending: Array<PromiseWithResolvers<number>> = [];
    const worker = new OperationalLogPurgeWorker({
      purgeExpiredOperationalLogs: () => {
        const run = Promise.withResolvers<number>();
        pending.push(run);
        return run.promise;
      },
    } as unknown as AnnotationService);
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    worker.start(1000);
    t.mock.timers.tick(1000);
    t.mock.timers.tick(1000);
    assert.equal(pending.length, 1, 'second tick is skipped while the first purge is running');

    pending[0]!.reject(new Error('connection terminated'));
    await settle(); // an unhandled rejection here would fail the test run
    assert.equal(logged.mock.callCount(), 1);

    t.mock.timers.tick(1000);
    assert.equal(pending.length, 2, 'the worker recovers after a failure');
    pending[1]!.resolve(3);
    await settle();
    assert.equal(worker.getLastRunSummary()?.purgedCount, 3);
    worker.stop();
  });
});

describe('@spriter/api — /import hardening', () => {
  it('keeps the 3D anchor of a RESOLVED pin locked and rolls the whole batch back', async () => {
    const { app, call } = await setup();
    const comments = [storedComment('cmt-1', HIEU_ID)];
    app.annotationRepo.seedRecord(pin({ status: 'RESOLVED', comments }));
    const before = structuredClone(await app.annotationRepo.findById('ann-1'));

    for (const change of [
      { status: 'RESOLVED', position: [5, 5, 5] },
      { status: 'RESOLVED', normal: [0, 0, 1] },
      { status: 'ARCHIVED', position: [5, 5, 5] },
    ]) {
      const res = await call('POST', IMPORT_PATH, {
        body: importBody([item({ id: 'ann-sibling' }), item({ comments, ...change })]),
      });
      assert.deepEqual(itemErrorsOf(res), [[1, 'ann-1', 'SPATIAL_LOCKED_WHEN_RESOLVED']]);
    }
    assert.deepEqual(await app.annotationRepo.findById('ann-1'), before);
    assert.equal(await app.annotationRepo.findById('ann-sibling'), undefined);
    assert.equal(app.publishedEvents.length, 0);

    // Same anchor, or reopening to IN_PROGRESS, stays allowed.
    const same = await call('POST', IMPORT_PATH, { body: importBody([item({ comments, status: 'RESOLVED' })]) });
    assert.equal(same.statusCode, 201);
    const reopened = await call('POST', IMPORT_PATH, {
      body: importBody([item({ comments, status: 'IN_PROGRESS', position: [5, 5, 5] })]),
    });
    assert.equal(reopened.statusCode, 201);
  });

  it('rejects reused and foreign comment ids in memory exactly like PostgreSQL', async () => {
    const { app, call } = await setup();
    app.annotationRepo.seedRecord(pin({ comments: [storedComment('cmt-owned', HIEU_ID)] }));
    const c = (id: string) => ({ id, authorId: HIEU_ID, content: LONG, createdAt: T0 });

    const duplicate = await call('POST', IMPORT_PATH, {
      body: importBody([
        item({ id: 'ann-a', comments: [c('cmt-x')] }),
        item({ id: 'ann-b', comments: [c('CMT-X')] }),
      ]),
    });
    assert.deepEqual(itemErrorsOf(duplicate), [[1, 'ann-b', 'DUPLICATE_COMMENT_ID']]);

    const foreign = await call('POST', IMPORT_PATH, {
      body: importBody([item({ id: 'ann-a' }), item({ id: 'ann-b', comments: [c('cmt-owned')] })]),
    });
    assert.deepEqual(itemErrorsOf(foreign), [[1, 'ann-b', 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION']]);
    assert.deepEqual(await app.annotationRepo.findByIds(['ann-a', 'ann-b']), []);
  });

  it('a REVIEWER can drop their own comments but never those of other users', async () => {
    const { app, hieu, call } = await setup();
    app.annotationRepo.seedRecord(
      pin({
        comments: [
          storedComment('cmt-own', HIEU_ID, 1),
          storedComment('cmt-lead', LEAD_ID, 2),
        ],
      }),
    );
    const res = await call('POST', IMPORT_PATH, {
      as: hieu,
      body: importBody([
        item({ comments: [{ id: 'cmt-new', authorId: HIEU_ID, content: LONG, createdAt: '2026-12-20T00:05:00Z' }] }),
      ]),
    });
    assert.equal(res.statusCode, 201);

    const listed = (await call('GET', LIST_PATH)).body.items[0];
    assert.deepEqual(
      listed.comments.map((c: any) => [c.id, c.authorId, c.createdAt]),
      [
        ['cmt-lead', LEAD_ID, '2026-12-20T00:02:00.000Z'],
        ['cmt-new', HIEU_ID, '2026-12-20T00:05:00.000Z'],
      ],
    );
    assert.deepEqual(res.body.annotations[0], listed, 'response equals the persisted annotation');
    const event = app.publishedEvents.at(-1) as Extract<ServerRealtimeEvent, { type: 'annotation:updated' }>;
    assert.equal(event.type, 'annotation:updated');
    assert.deepEqual(event.annotation, listed, 'broadcast equals the persisted annotation');
  });

  it('a PROJECT_LEAD import replaces the thread and keeps the creation time of the pin', async () => {
    const { app, call } = await setup();
    app.annotationRepo.seedRecord(pin({ comments: [storedComment('cmt-own', HIEU_ID)] }));
    const res = await call('POST', IMPORT_PATH, {
      body: importBody([item({ createdAt: '2020-01-01T00:00:00.000Z' })]),
    });
    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body.annotations[0].comments, []);
    assert.equal(res.body.annotations[0].createdAt, T0);
  });

  it('returns and broadcasts the rows read back from storage', async () => {
    class RenamingRepository extends InMemoryAnnotationRepository {
      public override async findByIds(ids: readonly string[]) {
        const rows = await super.findByIds(ids);
        return rows.map((r) => ({ ...r, author_name: 'Name from users table' }));
      }
    }
    const { app, call } = await setup(
      new SpriterApiApplication({ annotationRepo: new RenamingRepository() }) as SpriterApiApplication,
    );
    const res = await call('POST', IMPORT_PATH, { body: importBody([item({ authorName: 'Name from file' })]) });
    assert.equal(res.body.annotations[0].authorName, 'Name from users table');
    assert.equal((app.publishedEvents.at(-1) as any).annotation.authorName, 'Name from users table');
  });

  it('still reports success when reading back fails after the commit', async (t: TestContext) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { app, call } = await setup();
    app.annotationRepo.findByIds = async () => {
      throw new Error('connection terminated');
    };
    const res = await call('POST', IMPORT_PATH, { body: importBody([item()]) });
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.annotations[0].id, 'ann-1');
    assert.equal(logged.mock.callCount(), 1);
  });
});

describe('@spriter/api — /import CLONE_AS_NEW', () => {
  const MODEL_B = 'model-revision-b';
  const EXPORT_PATH = `/api/v1/models/${MODEL_ID}/export`;
  const CLONE_PATH = `/api/v1/models/${MODEL_B}/import`;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const PIN_1 = 'ann-1';
  const PIN_2 = 'ann-2';

  /** Model A holds a RESOLVED and an ARCHIVED pin, both immutable for a regular import. */
  async function setupRevisions() {
    const context = await setup();
    const { app, call } = context;
    app.annotationRepo.seedModel({
      id: MODEL_B,
      name: 'turbine_housing_v2.glb',
      storage_key: `models/${MODEL_B}/turbine_housing_v2.glb`,
      file_size: 16,
      file_hash: 'b'.repeat(64),
      status: 'READY',
      uploaded_by: LEAD_ID,
      created_at: T0,
    });
    app.annotationRepo.seedRecord(
      pin({
        id: PIN_1,
        status: 'RESOLVED',
        version: 7,
        author_name: 'Hieu',
        mesh_name: 'Blade_01',
        comments: [storedComment('cmt-1', HIEU_ID, 1), storedComment('cmt-2', LEAD_ID, 2, 'ok')],
      }),
    );
    app.annotationRepo.seedRecord(
      pin({
        id: PIN_2,
        author_id: LEAD_ID,
        status: 'ARCHIVED',
        version: 4,
        comments: [{ ...storedComment('cmt-3', LEAD_ID, 3), annotationId: PIN_2 }],
      }),
    );
    const payload = (await call('GET', EXPORT_PATH)).body as ExportFileV1;
    assert.equal(payload.annotations.length, 2);
    const source = async () => structuredClone(await app.annotationRepo.findByIds([PIN_1, PIN_2]));
    const target = async () =>
      (await call('GET', `/api/v1/models/${MODEL_B}/annotations`)).body.items as any[];
    const clone = (as: string, body: ExportFileV1 = payload) =>
      call('POST', CLONE_PATH, { as, body: { mode: 'CLONE_AS_NEW', payload: body } });
    return { ...context, payload, source, target, clone };
  }

  it('copies pins onto another model with fresh ids at version 1 and leaves the source untouched', async () => {
    const { app, lead, call, payload, source, target, clone } = await setupRevisions();
    const before = await source();

    // The other modes cannot do this: the ids belong to model A.
    const forced = await call('POST', CLONE_PATH, { body: { mode: 'FORCE_HASH_MISMATCH', payload } });
    assert.ok(itemErrorsOf(forced).every((e: any) => e[2] === 'ANNOTATION_ID_OWNED_BY_OTHER_MODEL'));

    const res = await clone(lead);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.importedCount, 2);

    const sourceIds = new Set(payload.annotations.flatMap((a) => [a.id, ...a.comments.map((c) => c.id)]));
    const cloneIds: string[] = [];
    for (const [i, copy] of res.body.annotations.entries()) {
      const original = payload.annotations[i]!;
      cloneIds.push(copy.id, ...copy.comments.map((c: any) => c.id));
      assert.deepEqual([copy.modelId, copy.version], [MODEL_B, 1]);
      assert.equal(copy.createdAt, copy.updatedAt);
      assert.notEqual(copy.createdAt, original.createdAt);
      for (const key of ['status', 'position', 'normal', 'cameraState', 'meshName', 'authorId', 'authorName'] as const) {
        assert.deepEqual(copy[key], original[key], key);
      }
      assert.deepEqual(
        copy.comments.map((c: any) => [c.annotationId, c.authorId, c.content, c.createdAt]),
        original.comments.map((c) => [copy.id, c.authorId, c.content, c.createdAt]),
      );
    }
    assert.equal(new Set(cloneIds).size, 5);
    assert.ok(cloneIds.every((id) => UUID.test(id) && !sourceIds.has(id)));

    assert.deepEqual(await source(), before);
    const byId = (list: any[]) => new Map(list.map((a) => [a.id, a]));
    assert.deepEqual(byId(await target()), byId(res.body.annotations));

    assert.deepEqual(
      app.publishedEvents.map((e: any) => [e.type, e.modelId, e.annotation]),
      res.body.annotations.map((a: any) => ['annotation:created', MODEL_B, a]),
    );
    assert.deepEqual(
      app.annotationRepo
        .getAuditLogs()
        .map((l) => [l.annotationId, l.actorId, l.outcome, l.expectedVersion, l.actualVersion]),
      res.body.annotations.map((a: any) => [a.id, LEAD_ID, 'CREATED', 0, 1]),
    );

    // Every run creates another independent set, and cloning onto the source model works too.
    assert.equal((await clone(lead)).statusCode, 201);
    assert.equal((await target()).length, 4);
    const sameModel = await call('POST', IMPORT_PATH, { body: { mode: 'CLONE_AS_NEW', payload } });
    assert.equal(sameModel.statusCode, 201);
    assert.deepEqual(await source(), before);
  });

  it('makes a REVIEWER the author of every cloned pin and comment', async () => {
    const { hieu, source, clone } = await setupRevisions();
    const before = await source();
    const res = await clone(hieu);
    assert.equal(res.statusCode, 201);
    const authors = res.body.annotations.flatMap((a: any) => [a, ...a.comments]);
    assert.equal(authors.length, 5);
    assert.deepEqual(new Set(authors.map((x: any) => x.authorId)), new Set([HIEU_ID]));
    assert.equal(new Set(authors.map((x: any) => x.authorName)).size, 1);
    assert.ok(authors[0].authorName);
    assert.deepEqual(
      res.body.annotations.map((a: any) => a.status).sort(),
      ['ARCHIVED', 'RESOLVED'],
    );
    assert.deepEqual(await source(), before);
  });

  it('still validates the whole file and writes nothing when one item is invalid', async () => {
    const { app, lead, payload, source, target, clone } = await setupRevisions();
    const before = await source();
    const good = item({ id: 'ann-good' });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: 'RESOLVED', comments: [] }, 'MISSING_RESOLUTION_COMMENT'],
      [{ status: 'ARCHIVED', comments: [storedComment('c', HIEU_ID, 0, 'short')] }, 'MISSING_RESOLUTION_COMMENT'],
      [{ normal: [0, 2, 0] }, 'INVALID_UNIT_NORMAL_VECTOR'],
      [{ createdAt: 'yesterday' }, 'INVALID_SCHEMA'],
      [{ meshName: 'm'.repeat(256) }, 'INVALID_SCHEMA'],
      [{ id: 'ann-good' }, 'DUPLICATE_ANNOTATION_ID'],
    ];
    for (const [overrides, reasonCode] of cases) {
      const bad = item({ id: 'ann-bad', ...overrides });
      const res = await clone(lead, { ...payload, annotations: [good, bad] as any });
      assert.deepEqual(itemErrorsOf(res), [[1, bad.id, reasonCode]]);
    }
    assert.deepEqual(await target(), []);
    assert.deepEqual(await source(), before);
    assert.equal(app.publishedEvents.length, 0);
    assert.equal(app.annotationRepo.getAuditLogs().length, 0);
  });

  it('accepts repeated comment ids and an empty annotation list', async () => {
    const { lead, payload, clone } = await setupRevisions();
    const comments = [storedComment('cmt-1', HIEU_ID)];
    const repeated = await clone(lead, {
      ...payload,
      annotations: [item({ id: 'a', comments }), item({ id: 'b', comments })] as any,
    });
    assert.equal(repeated.statusCode, 201);
    const ids = repeated.body.annotations.map((a: any) => a.comments[0].id);
    assert.notEqual(ids[0], ids[1]);

    const empty = await clone(lead, { ...payload, annotations: [] });
    assert.equal(empty.statusCode, 201);
    assert.deepEqual(empty.body, { importedCount: 0, annotations: [] });
  });
});

describe('@spriter/api — GET /api/v1/models', () => {
  it('requires auth and lists READY models newest first with fresh download URLs', async () => {
    const { app, hieu, call } = await setup();
    const base = {
      file_size: 16,
      file_hash: 'a'.repeat(64),
      uploaded_by: HIEU_ID,
    };
    await app.modelRepo.save({ ...base, id: 'm-new', name: 'new.glb', storage_key: 'models/m-new/new.glb', status: 'READY', created_at: '2026-12-01T00:00:00.000Z' });
    await app.modelRepo.save({ ...base, id: 'm-pending', name: 'p.glb', storage_key: 'models/m-pending/p.glb', status: 'UPLOAD_PENDING', created_at: '2026-12-02T00:00:00.000Z' });

    const anonymous = await app.handleRequest({ method: 'GET', path: '/api/v1/models' });
    assert.equal(anonymous.statusCode, 401);

    const res = await call('GET', '/api/v1/models', { as: hieu });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body), ['items']);
    assert.deepEqual(res.body.items.map((m: any) => m.id), ['m-new', MODEL_ID]);
    for (const model of res.body.items) {
      assert.equal(model.status, 'READY');
      assert.match(model.downloadUrl, /X-Amz-Signature=[0-9a-f]{64}$/);
    }
  });
});

describe('@spriter/api — /models/:modelId/revisions', () => {
  const MODEL_B = 'model-rev-b';
  const REVISIONS_PATH = `/api/v1/models/${MODEL_B}/revisions`;

  /** Model B is derived from MODEL_ID and holds copies b-1, b-2 (open) and b-archived. */
  async function setupRevisions() {
    let now = Date.parse(T0);
    const context = await setup(
      new SpriterApiApplication({ clock: { now: () => new Date((now += 1000)) } }),
    );
    const { app, hieu, call } = context;
    await app.modelRepo.save({
      id: MODEL_B,
      name: 'turbine_housing_v2.glb',
      storage_key: `models/${MODEL_B}/turbine_housing_v2.glb`,
      file_size: 16,
      file_hash: 'b'.repeat(64),
      status: 'READY',
      uploaded_by: LEAD_ID,
      created_at: T0,
    });
    for (const id of ['a-1', 'a-2']) app.annotationRepo.seedRecord(pin({ id }));
    for (const id of ['b-1', 'b-2']) app.annotationRepo.seedRecord(pin({ id, model_id: MODEL_B }));
    app.annotationRepo.seedRecord(pin({ id: 'b-archived', model_id: MODEL_B, status: 'ARCHIVED' }));
    const create = (body: unknown, path = REVISIONS_PATH) => call('POST', path, { as: hieu, body });
    const list = async (path = REVISIONS_PATH) => {
      const res = await call('GET', path);
      assert.equal(res.statusCode, 200);
      return res.body.items as any[];
    };
    return { ...context, create, list };
  }

  it('creates GLOBAL revisions, numbering derived models from Rev #2, and lists newest first', async () => {
    const { create, list } = await setupRevisions();
    assert.deepEqual(await list(), []);

    const first = await create({
      scope: 'GLOBAL',
      sourceModelId: MODEL_ID,
      summary: '  Thicker housing walls  ',
      addressedAnnotationIds: ['ignored'],
      sourceAnnotationIds: ['ignored'],
    });
    assert.equal(first.statusCode, 201);
    const { id, createdAt, authorName, ...rest } = first.body;
    assert.ok(id && authorName && !Number.isNaN(Date.parse(createdAt)));
    assert.deepEqual(rest, {
      modelId: MODEL_B,
      sourceModelId: MODEL_ID,
      revisionNumber: 2,
      scope: 'GLOBAL',
      summary: 'Thicker housing walls',
      authorId: HIEU_ID,
      addressedAnnotationIds: [],
    });

    const second = await create({ scope: 'GLOBAL', sourceModelId: MODEL_ID, summary: 'Next' });
    const third = await create({ scope: 'GLOBAL', summary: 'x'.repeat(500) });
    assert.deepEqual([second.body.revisionNumber, third.body.revisionNumber], [3, 4]);
    assert.deepEqual(await list(), [third.body, second.body, first.body]);

    // Without a source model numbering starts at 1, and other models are not affected.
    const sourcePath = `/api/v1/models/${MODEL_ID}/revisions`;
    assert.deepEqual(await list(sourcePath), []);
    assert.equal((await create({ scope: 'GLOBAL', summary: 'v1' }, sourcePath)).body.revisionNumber, 1);
  });

  it('continues numbering from the revisions of the source model', async () => {
    const { create } = await setupRevisions();
    const sourcePath = `/api/v1/models/${MODEL_ID}/revisions`;
    for (let i = 0; i < 4; i++) await create({ scope: 'GLOBAL', summary: `v${i}` }, sourcePath);
    const derived = await create({ scope: 'GLOBAL', sourceModelId: MODEL_ID, summary: 'derived' });
    assert.equal(derived.body.revisionNumber, 5);
  });

  it('links single-pin and multi-pin ANNOTATIONS revisions, deduplicating ids with their sources', async () => {
    const { create, list } = await setupRevisions();
    const single = await create({ scope: 'ANNOTATIONS', summary: 'Fix one', addressedAnnotationIds: ['b-1'] });
    assert.equal(single.statusCode, 201);
    assert.deepEqual(single.body.addressedAnnotationIds, ['b-1']);
    assert.equal('sourceAnnotationIds' in single.body, false);

    const multi = await create({
      scope: 'ANNOTATIONS',
      sourceModelId: MODEL_ID,
      summary: 'Fix both',
      addressedAnnotationIds: ['b-2', 'b-1', 'b-2'],
      sourceAnnotationIds: ['a-2', 'a-1', 'a-1'],
    });
    assert.equal(multi.statusCode, 201);
    assert.deepEqual(multi.body.addressedAnnotationIds, ['b-2', 'b-1']);
    assert.deepEqual(multi.body.sourceAnnotationIds, ['a-2', 'a-1']);
    assert.deepEqual(await list(), [multi.body, single.body]);
  });

  it('rejects invalid requests without storing anything', async () => {
    const { create, list } = await setupRevisions();
    const pins = (addressedAnnotationIds: unknown, extra: object = {}) => ({
      scope: 'ANNOTATIONS',
      summary: 'ok',
      addressedAnnotationIds,
      ...extra,
    });
    const cases: Array<[unknown, number, string]> = [
      [undefined, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL' }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: ' \n ' }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: 'x'.repeat(501) }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: 'a\0b' }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: 42 }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'global', summary: 'ok' }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: 'ok', sourceModelId: 7 }, 400, 'VALIDATION_FAILED'],
      [{ scope: 'GLOBAL', summary: 'ok', sourceModelId: 'nope' }, 404, 'MODEL_NOT_FOUND'],
      [pins(undefined), 400, 'VALIDATION_FAILED'],
      [pins([]), 400, 'VALIDATION_FAILED'],
      [pins('b-1'), 400, 'VALIDATION_FAILED'],
      [pins(['b-1', 3]), 400, 'VALIDATION_FAILED'],
      [pins(['b-1'], { sourceAnnotationIds: ['a-1', 'a-2'] }), 400, 'VALIDATION_FAILED'],
      [pins(['b-1', 'missing']), 422, 'VALIDATION_FAILED'],
      [pins(['b-1', 'a-1']), 422, 'VALIDATION_FAILED'],
      [pins(['b-1'], { sourceAnnotationIds: ['missing'] }), 422, 'VALIDATION_FAILED'],
      [pins(['b-1'], { sourceModelId: MODEL_ID, sourceAnnotationIds: ['b-2'] }), 422, 'VALIDATION_FAILED'],
      [pins(['b-1', 'b-archived']), 422, 'ANNOTATION_ARCHIVED_IMMUTABLE'],
    ];
    for (const [body, statusCode, errorCode] of cases) {
      const res = await create(body);
      assert.deepEqual([res.statusCode, res.body.errorCode], [statusCode, errorCode], JSON.stringify(body));
    }
    assert.deepEqual(await list(), []);
  });

  it('returns 404 for an unknown model and 401 without a token', async () => {
    const { app, call } = await setupRevisions();
    const body = { scope: 'GLOBAL', summary: 'ok' };
    for (const method of ['GET', 'POST'] as const) {
      const missing = await call(method, '/api/v1/models/nope/revisions', { body });
      assert.deepEqual([missing.statusCode, missing.body.errorCode], [404, 'MODEL_NOT_FOUND'], method);
      const anonymous = await app.handleRequest({ method, path: REVISIONS_PATH, body });
      assert.equal(anonymous.statusCode, 401, method);
    }
  });
});

describe('@spriter/api — list query hardening', () => {
  it('falls back to the default limit for unusable values and clamps the rest', async () => {
    const { app, call } = await setup();
    for (let i = 0; i < 60; i++) {
      app.annotationRepo.seedRecord(pin({ id: `ann-${String(i).padStart(3, '0')}` }));
    }
    for (const [limit, expected] of [['abc', 50], ['2.5', 50], ['Infinity', 50], ['-3', 1], ['0', 1], ['7', 7], ['999', 60]] as const) {
      const res = await call('GET', LIST_PATH, { query: { limit } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.items.length, expected, `limit=${limit}`);
    }
    assert.equal((await call('GET', LIST_PATH)).body.items.length, 50);
  });

  it('rejects invalid updatedAfter with 400 and hands the repository canonical UTC', async (t: TestContext) => {
    const { app, call } = await setup();
    for (const updatedAfter of ['', 'not-a-date', 'foo 1', '2026-13-01T00:00:00Z']) {
      const res = await call('GET', LIST_PATH, { query: { updatedAfter } });
      assert.deepEqual([res.statusCode, res.body.errorCode], [400, 'VALIDATION_FAILED'], updatedAfter);
    }
    const listByModel = t.mock.method(app.annotationRepo, 'listByModel');
    const ok = await call('GET', LIST_PATH, { query: { updatedAfter: '2026-12-20T07:00:00+07:00' } });
    assert.equal(ok.statusCode, 200);
    assert.equal(listByModel.mock.calls[0]?.arguments[1].updatedAfter, T0);
  });

  it('continues after a deleted cursor row and paginates mixed-case ids without gaps', async () => {
    const { app, call } = await setup();
    const ids = ['ann-B', 'ann-a', 'ann-c', 'ann-D', 'ann-e'];
    for (const id of ids) app.annotationRepo.seedRecord(pin({ id }));

    const page1 = (await call('GET', LIST_PATH, { query: { limit: '2' } })).body;
    assert.equal((await call('DELETE', `/api/v1/annotations/${page1.nextCursor}`)).statusCode, 200);

    const page2 = (await call('GET', LIST_PATH, { query: { limit: '10', cursor: page1.nextCursor } })).body;
    const seen = [...page1.items, ...page2.items].map((a: any) => a.id);
    assert.deepEqual(seen, [...ids].sort());
    assert.equal(page2.nextCursor, null);

    const past = (await call('GET', LIST_PATH, { query: { cursor: 'zzz' } })).body;
    assert.deepEqual(past.items, []);
  });

  it('decodes route params and rejects malformed percent-encoding', async () => {
    const { app, call } = await setup();
    app.annotationRepo.seedRecord(pin({ id: 'ann một/1' }));
    const id = encodeURIComponent('ann một/1');
    const patched = await call('PATCH', `/api/v1/annotations/${id}`, {
      body: { expectedVersion: 1, status: 'IN_PROGRESS' },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal((await call('GET', '/api/v1/models/model%2Dgltf-01')).statusCode, 200);

    for (const [method, path] of [
      ['GET', '/api/v1/models/%zz'],
      ['GET', '/api/v1/models/%E0%A4%A/annotations'],
      ['DELETE', '/api/v1/annotations/%'],
    ] as Array<[Method, string]>) {
      const res = await call(method, path);
      assert.deepEqual([res.statusCode, res.body.errorCode], [400, 'VALIDATION_FAILED'], path);
    }
  });
});

describe('@spriter/api — length limits', () => {
  it('register validates email, name and avatarUrl', async () => {
    const { call } = await setup();
    let n = 0;
    const register = (overrides: Record<string, unknown>) =>
      call('POST', '/api/v1/auth/register', {
        body: { email: `user${n++}@spriter.local`, name: 'New User', password: 'Password#2026', ...overrides },
      });
    const domain = '@spriter.local';
    const avatar = 'https://cdn.example.com/';
    for (const bad of [
      { email: 'a'.repeat(256 - domain.length) + domain },
      { name: 'n'.repeat(256) },
      { avatarUrl: 'javascript:alert(1)' },
      { avatarUrl: 'data:image/png;base64,AAAA' },
      { avatarUrl: '/relative.png' },
      { avatarUrl: 42 },
      { avatarUrl: avatar + 'a'.repeat(2049 - avatar.length) },
    ]) {
      const res = await register(bad);
      assert.deepEqual([res.statusCode, res.body.errorCode], [422, 'VALIDATION_FAILED'], Object.keys(bad)[0]);
    }
    const ok = await register({
      email: 'a'.repeat(255 - domain.length) + domain,
      name: 'n'.repeat(255),
      avatarUrl: avatar + 'a'.repeat(2048 - avatar.length),
    });
    assert.equal(ok.statusCode, 201);
  });

  it('upload-url validates fileName length and basename', async () => {
    const { call } = await setup();
    const upload = (fileName: string) =>
      call('POST', '/api/v1/models/upload-url', { body: { fileName, fileSize: 16, fileHash: 'a'.repeat(64) } });
    for (const bad of ['.glb', ' .gltf', 'folder/.glb', 'folder\\.glb', `${'a'.repeat(252)}.glb`]) {
      const res = await upload(bad);
      assert.deepEqual([res.statusCode, res.body.errorCode], [400, 'VALIDATION_FAILED'], bad.slice(0, 20));
    }
    assert.equal((await upload(`${'a'.repeat(251)}.glb`)).statusCode, 201);
  });

  it('meshName is limited to 255 characters on create and import', async () => {
    const { app, call } = await setup();
    const create = (meshName: unknown) =>
      call('POST', LIST_PATH, {
        body: {
          position: [0, 0, 0],
          normal: [0, 1, 0],
          cameraState: { position: [1, 1, 1], target: [0, 0, 0] },
          initialComment: LONG,
          meshName,
        },
      });
    for (const bad of ['m'.repeat(256), 42]) {
      const created = await create(bad);
      assert.deepEqual([created.statusCode, created.body.errorCode], [422, 'VALIDATION_FAILED']);
      const imported = await call('POST', IMPORT_PATH, { body: importBody([item({ meshName: bad })]) });
      assert.deepEqual(itemErrorsOf(imported), [[0, 'ann-1', 'INVALID_SCHEMA']]);
    }
    assert.equal(await app.annotationRepo.findById('ann-1'), undefined);
    assert.equal((await create('m'.repeat(255))).statusCode, 201);
  });
});

describe('@spriter/api — auth, storage and server hardening', () => {
  it('concurrent registrations of one email create exactly one account', async () => {
    const { call } = await setup();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        call('POST', '/api/v1/auth/register', {
          body: { email: i % 2 ? 'Race@Spriter.local' : 'race@spriter.local', name: `Racer ${i}`, password: 'Password#2026' },
        }),
      ),
    );
    const byStatus = results.map((r) => r.statusCode).sort();
    assert.deepEqual(byStatus, [201, 409, 409, 409, 409]);
    assert.ok(results.filter((r) => r.statusCode === 409).every((r) => r.body.errorCode === 'EMAIL_ALREADY_EXISTS'));
  });

  it('InMemoryUserRepository rejects an email owned by another id', async () => {
    const repo = new InMemoryUserRepository();
    const existing = (await repo.findByEmail('lead@spriter.local'))!;
    await assert.rejects(
      repo.insert({ ...existing, id: 'someone-else', email: ' LEAD@spriter.local ' }),
      (err: any) => err.code === 'EMAIL_ALREADY_EXISTS',
    );
    assert.equal((await repo.findByEmail('lead@spriter.local'))?.id, existing.id);
    assert.equal(await repo.findById('someone-else'), undefined);
  });

  it('S3 verification fails closed when the .glb header cannot be read', async () => {
    const verify = (rangeResponse: () => Promise<Response>, key = 'models/m/part.glb') =>
      new S3CompatiblePresignerAdapter('http://s3.test', 'models', 's', 'k', 'us-east-1', () => new Date(), {
        verifyUploads: true,
        fetchImpl: (async (_url: unknown, init?: RequestInit) =>
          init?.method === 'HEAD'
            ? new Response(null, { status: 200, headers: { 'content-length': '16' } })
            : rangeResponse()) as typeof fetch,
      }).verifyUploadedObject(key);

    const networkError = async () => {
      throw new TypeError('fetch failed');
    };
    assert.equal((await verify(networkError)).magicHex, '');
    assert.equal((await verify(async () => new Response(null, { status: 503 }))).magicHex, '');
    assert.equal((await verify(async () => new Response('glTF', { status: 206 }))).magicHex, '676c5446');
    assert.equal((await verify(networkError, 'models/m/scene.gltf')).magicHex, undefined);
  });

  it('confirm is rejected, and stays retryable, while the .glb header cannot be read', async () => {
    let headerReadable = false;
    const storage = new S3CompatiblePresignerAdapter('http://s3.test', 'models', 's', 'k', 'us-east-1', () => new Date(), {
      verifyUploads: true,
      fetchImpl: (async (_url: unknown, init?: RequestInit) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'content-length': '16' } })
          : headerReadable
            ? new Response('glTF', { status: 206 })
            : new Response(null, { status: 503 })) as typeof fetch,
    });
    const { call } = await setup(new SpriterApiApplication({ storage }));
    const dto = { fileSize: 16, fileHash: 'a'.repeat(64) };
    const { modelId } = (await call('POST', '/api/v1/models/upload-url', { body: { fileName: 'part.glb', ...dto } })).body;

    assert.equal((await call('POST', `/api/v1/models/${modelId}/confirm`, { body: dto })).statusCode, 422);
    headerReadable = true;
    assert.equal((await call('POST', `/api/v1/models/${modelId}/confirm`, { body: dto })).statusCode, 200);
  });

  it('server parses JSON for any Content-Type casing and logs unexpected errors', async (t: TestContext) => {
    const { app } = await setup();
    const logged = t.mock.method(console, 'error', () => {});
    const started = startSpriterHttpServer(0, { app });
    try {
      if (!started.server.listening) {
        await new Promise((resolve) => started.server.once('listening', resolve));
      }
      const baseUrl = `http://127.0.0.1:${(started.server.address() as AddressInfo).port}`;
      const login = () =>
        fetch(`${baseUrl}/api/v1/auth/login?token=secret`, {
          method: 'POST',
          headers: { 'Content-Type': 'Application/JSON; Charset=UTF-8' },
          body: JSON.stringify({ email: 'lead@spriter.local', password: 'SpriterLead#2026' }),
        });
      assert.equal((await login()).status, 200);
      assert.equal(logged.mock.callCount(), 0);

      const failure = new Error('database is down');
      app.userRepo.findByEmail = async () => {
        throw failure;
      };
      const failed = await login();
      assert.equal(failed.status, 500);
      assert.doesNotMatch(await failed.text(), /database is down/);
      assert.equal(logged.mock.callCount(), 1);
      const [message, error] = logged.mock.calls[0]!.arguments;
      assert.equal(error, failure);
      assert.doesNotMatch(String(message), /secret/);
    } finally {
      await started.close();
    }
  });
});
