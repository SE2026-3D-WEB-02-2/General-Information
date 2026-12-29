import assert from 'node:assert/strict';
import { createHash, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  ADR_001_CONFLICT_RATE_THRESHOLD,
  type ExportFileV1,
  type OperationalTelemetryDto,
} from '@spriter/shared';
import {
  type PgClientLike,
  type PgPoolLike,
  PgSqlExecutor,
  type SqlExecutorPort,
} from '../src/db/pg-executor.ts';
import {
  createPostgresStorage,
  type PostgresStorageBundle,
} from '../src/db/postgres-storage-factory.ts';
import {
  isValidUuid,
  POSTGRES_SEED_HIEU_ID,
  POSTGRES_SEED_HUY_ID,
  POSTGRES_SEED_LEAD_ID,
  POSTGRES_SEED_MODEL_FILE_HASH,
  POSTGRES_SEED_MODEL_FILE_SIZE,
  POSTGRES_SEED_MODEL_ID,
} from '../src/db/seed-constants.ts';
import { SpriterApiApplication } from '../src/http/app-router.ts';
import { PostgresAnnotationRepository } from '../src/modules/annotations/adapters/postgres.repository.ts';
import {
  ImportPersistenceValidationError,
  ImportVersionGuardError,
  type InternalDbAnnotationRecord,
  type OperationalAuditLogEntry,
} from '../src/modules/annotations/domain/ports.ts';
import {
  DuplicateUserEmailError,
  getDefaultPostgresSeedUsers,
  PostgresUserRepository,
} from '../src/modules/auth/adapters/postgres-user.repository.ts';
import {
  getDefaultPostgresSeedModel,
  PostgresModelRepository,
} from '../src/modules/models/adapters/postgres-model.repository.ts';
import { PostgresModelRevisionRepository } from '../src/modules/models/adapters/postgres-revision.repository.ts';
import {
  type InternalDbModelRevisionRecord,
  RevisionAnnotationMissingError,
} from '../src/modules/models/domain/ports.ts';
import { startSpriterServerWithStorage } from '../src/server.ts';

const ALL_MIGRATIONS = [
  '0000_init.sql',
  '0001_audit_deleted_outcome.sql',
  '0002_model_revisions.sql',
];

function verifyScryptFormat(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const candidate = Buffer.from(scryptSync(password, salt, 64).toString('hex'), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function makePgError(code: string, message: string, constraint?: string): Error & {
  code: string;
  constraint?: string;
} {
  const err = new Error(message) as Error & { code: string; constraint?: string };
  err.code = code;
  if (constraint) {
    err.constraint = constraint;
  }
  return err;
}

function createFakePool(
  handler: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>,
) {
  const events: string[] = [];
  const queries: Array<{ sql: string; params?: unknown[]; onClient: boolean }> = [];
  let endCalls = 0;

  const pool: PgPoolLike = {
    async query(sql, params) {
      queries.push({ sql: normalizeSql(sql), params, onClient: false });
      return handler(sql, params);
    },
    async connect(): Promise<PgClientLike> {
      events.push('connect');
      return {
        async query(sql, params) {
          const normalized = normalizeSql(sql);
          events.push(`client:${normalized.split(' ').slice(0, 3).join(' ')}`);
          queries.push({ sql: normalized, params, onClient: true });
          return handler(sql, params);
        },
        release(err) {
          events.push(err ? 'release:destroy' : 'release');
        },
      };
    },
    async end() {
      endCalls += 1;
      events.push('end');
    },
  };

  return { pool, events, queries, getEndCalls: () => endCalls };
}

// ============================================================================
// PART A — Unconditional Unit Suite (No Docker / Live PostgreSQL Required)
// ============================================================================
describe('@spriter/api — PostgreSQL Persistence Unit Suite (Part A: Driver & SQL Behavior)', () => {
  it('1. PgSqlExecutor manages connect/BEGIN/COMMIT/ROLLBACK/release, SAVEPOINT nesting, runMigrations(), and idempotent close()', async () => {
    // 1a. Commit path + null rowCount coercion + simple-query-protocol (no params arg when empty)
    let sawParamsArgWhenEmpty = false;
    const commitMock = createFakePool(async (sql, params) => {
      if (sql === 'SELECT 1 AS ok' && params !== undefined) {
        sawParamsArgWhenEmpty = true;
      }
      if (sql === 'SELECT 1 AS ok') {
        return { rows: [{ ok: 1 }], rowCount: null };
      }
      return { rows: [{ value: 42 }], rowCount: 1 };
    });

    const executor = new PgSqlExecutor(commitMock.pool);
    assert.equal(await executor.ping(), true);
    assert.equal(sawParamsArgWhenEmpty, false, 'empty params must not pass array so DDL simple-query works');

    const txResult = await executor.transaction(async (tx) => {
      const inner = await tx.query<{ value: number }>('SELECT $1::int AS value', [42]);
      // Nested transaction uses SAVEPOINT
      const nestedVal = await tx.transaction(async (spTx) => {
        const r = await spTx.query<{ value: number }>('SELECT 7 AS value');
        return r.rows[0]?.value ?? 0;
      });
      return (inner.rows[0]?.value ?? 0) + nestedVal;
    });
    assert.equal(txResult, 84);
    assert.deepEqual(commitMock.events, [
      'connect',
      'client:BEGIN',
      'client:SELECT $1::int AS',
      'client:SAVEPOINT sp_1',
      'client:SELECT 7 AS',
      'client:RELEASE SAVEPOINT sp_1',
      'client:COMMIT',
      'release',
    ]);

    // 1b. Rollback path on callback error
    const rollbackMock = createFakePool(async (sql) => {
      if (sql.includes('BOOM')) {
        throw new Error('forced query failure');
      }
      return { rows: [], rowCount: 0 };
    });
    const rollbackExec = new PgSqlExecutor(rollbackMock.pool);
    await assert.rejects(
      () =>
        rollbackExec.transaction(async (tx) => {
          await tx.query('INSERT INTO boom VALUES (1) -- BOOM');
        }),
      /forced query failure/,
    );
    assert.deepEqual(rollbackMock.events, [
      'connect',
      'client:BEGIN',
      'client:INSERT INTO boom',
      'client:ROLLBACK',
      'release',
    ]);

    // 1c. Broken connection when ROLLBACK itself fails -> release(true) destroys client
    const brokenRollbackMock = createFakePool(async (sql) => {
      if (sql === 'ROLLBACK') {
        throw new Error('connection terminated unexpectedly');
      }
      if (sql === 'FAIL_ME') {
        throw new Error('statement failed');
      }
      return { rows: [], rowCount: 0 };
    });
    const brokenExec = new PgSqlExecutor(brokenRollbackMock.pool);
    await assert.rejects(
      () =>
        brokenExec.transaction(async (tx) => {
          await tx.query('FAIL_ME');
        }),
      /statement failed/,
    );
    assert.ok(brokenRollbackMock.events.includes('release:destroy'));

    // 1d. Nested SAVEPOINT rollback preserves outer transaction
    const savepointRollbackMock = createFakePool(async (sql) => {
      if (sql === 'INNER_FAIL') {
        throw new Error('inner constraint');
      }
      return { rows: [], rowCount: 1 };
    });
    const spExec = new PgSqlExecutor(savepointRollbackMock.pool);
    await spExec.transaction(async (tx) => {
      await assert.rejects(
        () =>
          tx.transaction(async (nested) => {
            await nested.query('INNER_FAIL');
          }),
        /inner constraint/,
      );
      await tx.query('SELECT 1');
    });
    assert.deepEqual(savepointRollbackMock.events, [
      'connect',
      'client:BEGIN',
      'client:SAVEPOINT sp_1',
      'client:INNER_FAIL',
      'client:ROLLBACK TO SAVEPOINT',
      'client:SELECT 1',
      'client:COMMIT',
      'release',
    ]);

    // 1e. runMigrations() applies every migration in sorted order
    const migrationMock = createFakePool(async () => ({ rows: [], rowCount: 0 }));
    const migrationExec = new PgSqlExecutor(migrationMock.pool);
    const applied = await migrationExec.runMigrations();
    assert.deepEqual(applied, ALL_MIGRATIONS);
    const ddlQueries = migrationMock.queries.filter(
      (q) => q.onClient && q.sql !== 'BEGIN' && q.sql !== 'COMMIT',
    );
    assert.equal(ddlQueries.length, 3);
    assert.ok(ddlQueries[0]?.sql.includes('CREATE TABLE IF NOT EXISTS annotations'));
    assert.ok(ddlQueries[1]?.sql.includes("'DELETED'"));
    assert.ok(ddlQueries[2]?.sql.includes('CREATE TABLE IF NOT EXISTS model_revision_annotations'));
    assert.equal(ddlQueries[0]?.params, undefined);

    // 1f. Idempotent close() calls pool.end() only once
    await migrationExec.close();
    await migrationExec.close();
    assert.equal(migrationMock.getEndCalls(), 1);
  });

  it('2. PostgresUserRepository handles CRUD, Date->ISO normalization, invalid-UUID guard, PG 23505 unique violation, and seedDefaultUsers()', async () => {
    const executed: Array<{ sql: string; params?: readonly unknown[] }> = [];
    const createdDate = new Date('2026-10-25T08:30:00.000Z');
    let nextError: Error | null = null;

    const fakeDb: SqlExecutorPort = {
      async query(sql, params) {
        executed.push({ sql: normalizeSql(sql), params });
        if (nextError) {
          const err = nextError;
          nextError = null;
          throw err;
        }
        if (sql.includes('FROM users')) {
          return {
            rows: [
              {
                id: POSTGRES_SEED_LEAD_ID,
                email: 'lead@spriter.local',
                name: 'Nekover2 (Tech Lead)',
                avatar_url: null,
                role: 'PROJECT_LEAD',
                password_hash: 'scrypt$salt$hash',
                created_at: createdDate,
              } as any,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      async transaction(fn) {
        return fn(this);
      },
    };

    const userRepo = new PostgresUserRepository(fakeDb);

    // Non-UUID findById short-circuits with 0 DB queries (never throws 22P02)
    assert.equal(await userRepo.findById('user-lead-nekover2'), undefined);
    assert.equal(await userRepo.findById('not-a-uuid'), undefined);
    assert.equal(executed.length, 0);

    // Valid UUID findById normalizes Date -> ISO string and omits null avatar_url
    const foundById = await userRepo.findById(POSTGRES_SEED_LEAD_ID);
    assert.ok(foundById);
    assert.equal(foundById.id, POSTGRES_SEED_LEAD_ID);
    assert.equal(foundById.created_at, '2026-10-25T08:30:00.000Z');
    assert.equal('avatar_url' in foundById, false);

    // findByEmail normalizes whitespace/case
    const foundByEmail = await userRepo.findByEmail('  LEAD@Spriter.Local ');
    assert.ok(foundByEmail);
    assert.equal(executed[1]?.params?.[0], 'lead@spriter.local');

    // PG 23505 on email maps to typed DuplicateUserEmailError
    nextError = makePgError('23505', 'duplicate key value violates unique constraint "users_email_key"', 'users_email_key');
    await assert.rejects(
      () =>
        userRepo.insert({
          id: randomUUID(),
          email: 'Lead@Spriter.Local',
          name: 'Dup User',
          role: 'REVIEWER',
          password_hash: 'scrypt$a$b',
          created_at: '2026-10-25T00:00:00.000Z',
        }),
      (err: unknown) => {
        assert.ok(err instanceof DuplicateUserEmailError);
        assert.equal(err.code, 'EMAIL_ALREADY_EXISTS');
        assert.equal(err.pgCode, '23505');
        assert.equal(err.email, 'lead@spriter.local');
        return true;
      },
    );

    // seedDefaultUsers() inserts 3 deterministic UUIDv4 accounts with valid scrypt hashes
    executed.length = 0;
    await userRepo.seedDefaultUsers();
    assert.equal(executed.length, 3);
    assert.ok(executed.every((q) => q.sql.includes('ON CONFLICT DO NOTHING')));

    const defaults = getDefaultPostgresSeedUsers();
    assert.deepEqual(
      defaults.map((u) => u.id),
      [POSTGRES_SEED_LEAD_ID, POSTGRES_SEED_HUY_ID, POSTGRES_SEED_HIEU_ID],
    );
    assert.ok(defaults.every((u) => isValidUuid(u.id)));
    assert.equal(verifyScryptFormat('SpriterLead#2026', defaults[0]!.password_hash), true);
    assert.equal(verifyScryptFormat('Spriter3D#2026', defaults[1]!.password_hash), true);
    assert.equal(verifyScryptFormat('SpriterUI#2026', defaults[2]!.password_hash), true);
  });

  it('3. PostgresModelRepository coerces BIGINT file_size string -> number, guards non-UUID findById, upserts on save(), and seeds default model', async () => {
    const executed: Array<{ sql: string; params?: readonly unknown[] }> = [];
    const createdDate = new Date('2026-10-25T09:00:00.000Z');

    const fakeDb: SqlExecutorPort = {
      async query(sql, params) {
        executed.push({ sql: normalizeSql(sql), params });
        if (sql.includes('FROM models')) {
          return {
            rows: [
              {
                id: POSTGRES_SEED_MODEL_ID,
                name: 'huge_turbine.glb',
                storage_key: `models/${POSTGRES_SEED_MODEL_ID}/huge_turbine.glb`,
                file_size: '3500000000', // BIGINT comes back as string from `pg`
                file_hash: 'a'.repeat(64),
                status: 'READY',
                uploaded_by: POSTGRES_SEED_LEAD_ID,
                created_at: createdDate,
              } as any,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
      async transaction(fn) {
        return fn(this);
      },
    };

    const modelRepo = new PostgresModelRepository(fakeDb);

    // Invalid UUID short-circuits with 0 DB queries
    assert.equal(await modelRepo.findById('model-gltf-01'), undefined);
    assert.equal(executed.length, 0);

    // Valid UUID converts BIGINT string to number & Date to ISO string
    const model = await modelRepo.findById(POSTGRES_SEED_MODEL_ID);
    assert.ok(model);
    assert.equal(typeof model.file_size, 'number');
    assert.equal(model.file_size, 3_500_000_000);
    assert.equal(model.created_at, '2026-10-25T09:00:00.000Z');

    // listAll() maps BIGINT string too
    const all = await modelRepo.listAll();
    assert.equal(all.length, 1);
    assert.equal(all[0]?.file_size, 3_500_000_000);

    // save() performs ON CONFLICT (id) DO UPDATE upsert
    executed.length = 0;
    const defaultModel = getDefaultPostgresSeedModel();
    await modelRepo.save(defaultModel);
    assert.equal(executed.length, 1);
    assert.ok(executed[0]!.sql.includes('ON CONFLICT (id) DO UPDATE SET'));

    // seedDefaultModel() uses deterministic UUIDv4 + ON CONFLICT (id) DO NOTHING
    executed.length = 0;
    await modelRepo.seedDefaultModel();
    assert.equal(executed.length, 1);
    assert.ok(executed[0]!.sql.includes('ON CONFLICT (id) DO NOTHING'));
    assert.equal(executed[0]!.params?.[0], POSTGRES_SEED_MODEL_ID);
    assert.equal(executed[0]!.params?.[6], POSTGRES_SEED_LEAD_ID);
  });

  it('4. PostgresAnnotationRepository fixes user joins, UUID cursor ($4::uuid), Date->ISO normalization, listVersionIndex, and SQL telemetry without cachedLogs leaks', async () => {
    const modelId = POSTGRES_SEED_MODEL_ID;
    const ann1Id = '00000000-0000-4000-8000-000000001001';
    const ann2Id = '00000000-0000-4000-8000-000000001002';
    const executed: Array<{ sql: string; params?: readonly unknown[] }> = [];
    let failOnAuditInsert = false;

    const fakeDb: SqlExecutorPort = {
      async query(sql, params) {
        const normalized = normalizeSql(sql);
        executed.push({ sql: normalized, params });

        if (failOnAuditInsert && normalized.startsWith('INSERT INTO operational_audit_logs')) {
          throw new Error('simulated audit insert rollback');
        }

        if (normalized.startsWith('SELECT COUNT(*)::int AS total FROM annotations')) {
          return { rows: [{ total: 2 } as any], rowCount: 1 };
        }

        if (normalized.startsWith('SELECT a.id, a.model_id')) {
          return {
            rows: [
              {
                id: ann1Id,
                model_id: modelId,
                author_id: POSTGRES_SEED_HIEU_ID,
                author_name: 'Hồ Trọng Hiếu (Collab UI)',
                status: 'OPEN',
                version: 2,
                position: [1, 2, 3],
                normal: [0, 1, 0],
                camera_state: { position: [3, 4, 5], target: [1, 2, 3] },
                mesh_name: null,
                created_at: new Date('2026-10-25T04:00:00.000Z'),
                updated_at: new Date('2026-10-25T05:00:00.000Z'),
                comments: [
                  {
                    id: '00000000-0000-4000-8000-000000002001',
                    annotationId: ann1Id,
                    authorId: POSTGRES_SEED_HIEU_ID,
                    authorName: 'Hồ Trọng Hiếu (Collab UI)',
                    content: 'Initial review finding on turbine casing.',
                    createdAt: '2026-10-25T04:00:00+00:00',
                  },
                  {
                    id: '00000000-0000-4000-8000-000000002002',
                    annotationId: ann1Id,
                    authorId: POSTGRES_SEED_LEAD_ID,
                    authorName: null,
                    content: 'Acknowledged by lead.',
                    createdAt: '2026-10-25T05:00:00.500000+00:00',
                  },
                ],
              } as any,
              ...(normalized.includes('LIMIT $5')
                ? [
                    {
                      id: ann2Id,
                      model_id: modelId,
                      author_id: POSTGRES_SEED_LEAD_ID,
                      author_name: 'Nekover2 (Tech Lead)',
                      status: 'OPEN',
                      version: 1,
                      position: [0, 0, 0],
                      normal: [0, 1, 0],
                      camera_state: { position: [0, 0, 5], target: [0, 0, 0] },
                      mesh_name: 'Rotor',
                      created_at: new Date('2026-10-25T06:00:00.000Z'),
                      updated_at: new Date('2026-10-25T06:00:00.000Z'),
                      comments: [],
                    } as any,
                  ]
                : []),
            ],
            rowCount: normalized.includes('LIMIT $5') ? 2 : 1,
          };
        }

        if (normalized.startsWith('SELECT id, version FROM annotations')) {
          return {
            rows: [
              { id: ann1Id, version: 2 } as any,
              { id: ann2Id, version: '5' } as any,
            ],
            rowCount: 2,
          };
        }

        if (normalized.includes('FROM operational_audit_logs') && normalized.includes('FILTER')) {
          return {
            rows: [
              {
                total_audit_events: 15, // includes CREATED & DELETED
                updated_count: 8,
                conflict_count: 2,
                invariant_violation_count: 0,
              } as any,
            ],
            rowCount: 1,
          };
        }

        if (normalized.startsWith('SELECT event_id, annotation_id')) {
          return {
            rows: [
              {
                event_id: 'evt-1',
                annotation_id: ann1Id,
                actor_id: POSTGRES_SEED_LEAD_ID,
                outcome: 'UPDATED',
                expected_version: 1,
                actual_version: 2,
                created_at: new Date('2026-10-25T05:00:00.000Z'),
                expires_at: new Date('2026-11-01T05:00:00.000Z'),
              } as any,
            ],
            rowCount: 1,
          };
        }

        if (normalized.startsWith('DELETE FROM operational_audit_logs')) {
          return { rows: [], rowCount: 7 };
        }

        return { rows: [], rowCount: 1 };
      },
      async transaction(fn) {
        return fn(this);
      },
    };

    const repo = new PostgresAnnotationRepository(fakeDb, { strictUuidCheck: true });

    // 4a. Invalid UUID guards return undefined/empty/false with 0 SQL round-trips
    assert.equal(await repo.findModelById('not-a-uuid'), undefined);
    assert.equal(await repo.findById('not-a-uuid'), undefined);
    assert.deepEqual(await repo.listVersionIndex('not-a-uuid'), []);
    assert.deepEqual(await repo.listByModel('not-a-uuid', { limit: 10 }), {
      rows: [],
      nextCursor: null,
      totalCount: 0,
    });
    assert.deepEqual(await repo.listByModel(modelId, { cursor: 'not-a-uuid', limit: 10 }), {
      rows: [],
      nextCursor: null,
      totalCount: 0,
    });
    assert.equal(
      await repo.deleteById('not-a-uuid', {
        eventId: 'e-bad',
        annotationId: 'not-a-uuid',
        actorId: POSTGRES_SEED_LEAD_ID,
        outcome: 'UPDATED',
        expectedVersion: 1,
        actualVersion: 2,
        createdAt: '2026-10-25T00:00:00.000Z',
        expiresAt: '2026-11-01T00:00:00.000Z',
      }),
      false,
    );
    assert.equal(executed.length, 0);

    // 4b. findById() joins users for BOTH author_name and comments[].authorName and normalizes Date/RFC3339 -> ISO
    const found = await repo.findById(ann1Id);
    assert.ok(found);
    assert.equal(found.author_name, 'Hồ Trọng Hiếu (Collab UI)');
    assert.equal('mesh_name' in found, false, 'SQL NULL mesh_name should not leak as null');
    assert.equal(found.created_at, '2026-10-25T04:00:00.000Z');
    assert.equal(found.updated_at, '2026-10-25T05:00:00.000Z');
    assert.equal(found.comments[0]?.authorName, 'Hồ Trọng Hiếu (Collab UI)');
    assert.equal(found.comments[0]?.createdAt, '2026-10-25T04:00:00.000Z');
    assert.equal('authorName' in found.comments[1]!, false, 'SQL NULL comment authorName omitted');
    assert.equal(found.comments[1]?.createdAt, '2026-10-25T05:00:00.500Z');

    const findSql = executed[0]!.sql;
    assert.ok(findSql.includes('LEFT JOIN users u ON u.id = a.author_id'));
    assert.ok(findSql.includes('u.name AS author_name'));
    assert.ok(findSql.includes('LEFT JOIN users cu ON cu.id = c.author_id'));
    assert.ok(findSql.includes("'authorName', cu.name"));

    // 4b-ii. findByIds() filters invalid UUIDs, short-circuits on empty, and queries ANY($1::uuid[]) with user joins
    executed.length = 0;
    assert.deepEqual(await repo.findByIds([]), []);
    assert.deepEqual(await repo.findByIds(['not-a-uuid', 'ann-legacy-1']), []);
    assert.equal(executed.length, 0, 'non-UUID / empty findByIds must issue 0 queries');

    const batchRows = await repo.findByIds([ann1Id, 'not-a-uuid', ann1Id]);
    assert.equal(executed.length, 1);
    assert.ok(executed[0]!.sql.includes('WHERE a.id = ANY($1::uuid[])'));
    assert.ok(executed[0]!.sql.includes('LEFT JOIN users u ON u.id = a.author_id'));
    assert.ok(executed[0]!.sql.includes('LEFT JOIN users cu ON cu.id = c.author_id'));
    assert.deepEqual(executed[0]!.params, [[ann1Id]]);
    assert.equal(batchRows.length, 1);
    assert.equal(batchRows[0]?.author_name, 'Hồ Trọng Hiếu (Collab UI)');
    assert.equal(batchRows[0]?.comments[0]?.authorName, 'Hồ Trọng Hiếu (Collab UI)');

    // 4c. listByModel() uses BOTH user joins AND ($4::uuid IS NULL OR a.id > $4::uuid) cursor check
    executed.length = 0;
    const page = await repo.listByModel(modelId, { limit: 1, cursor: ann1Id });
    assert.equal(page.totalCount, 2);
    assert.equal(page.rows.length, 1);
    assert.equal(page.nextCursor, ann1Id);
    assert.equal(page.rows[0]?.author_name, 'Hồ Trọng Hiếu (Collab UI)');
    assert.equal(page.rows[0]?.comments[0]?.authorName, 'Hồ Trọng Hiếu (Collab UI)');
    assert.equal(typeof page.rows[0]?.updated_at, 'string');

    const listSql = executed[1]!.sql;
    assert.ok(listSql.includes('LEFT JOIN users u ON u.id = a.author_id'));
    assert.ok(listSql.includes('LEFT JOIN users cu ON cu.id = c.author_id'));
    assert.ok(listSql.includes('($4::uuid IS NULL OR a.id > $4::uuid)'));
    assert.equal(listSql.includes('$4::varchar'), false, 'must never compare UUID column against varchar');

    // 4d. listVersionIndex() lightweight query
    executed.length = 0;
    const versionIndex = await repo.listVersionIndex(modelId);
    assert.deepEqual(versionIndex, [
      { id: ann1Id, version: 2 },
      { id: ann2Id, version: 5 },
    ]);
    assert.equal(
      executed[0]!.sql,
      'SELECT id, version FROM annotations WHERE model_id = $1 ORDER BY id ASC',
    );

    // 4e. Zero uncommitted cachedLogs leak when transaction fails/rolls back
    failOnAuditInsert = true;
    const audit: OperationalAuditLogEntry = {
      eventId: 'evt-rollback-1',
      annotationId: ann1Id,
      actorId: POSTGRES_SEED_LEAD_ID,
      outcome: 'UPDATED',
      expectedVersion: 2,
      actualVersion: 3,
      createdAt: '2026-10-25T06:00:00.000Z',
      expiresAt: '2026-11-01T06:00:00.000Z',
    };
    await assert.rejects(
      () =>
        repo.updateIfVersion(
          ann1Id,
          2,
          {
            id: ann1Id,
            model_id: modelId,
            author_id: POSTGRES_SEED_HIEU_ID,
            status: 'IN_PROGRESS',
            version: 3,
            position: [1, 2, 3],
            normal: [0, 1, 0],
            comments: [],
            updated_at: '2026-10-25T06:00:00.000Z',
          },
          audit,
        ),
      /simulated audit insert rollback/,
    );
    assert.equal(repo.getAuditLogs().length, 0, 'rolled-back audit must never leak into RAM');

    // 4f. SQL-backed listAuditLogsFromDb() & getOperationalTelemetryFromDb()
    failOnAuditInsert = false;
    const now = new Date('2026-10-26T00:00:00.000Z');
    const dbLogs = await repo.listAuditLogsFromDb(now);
    assert.equal(dbLogs.length, 1);
    assert.equal(dbLogs[0]?.eventId, 'evt-1');
    assert.equal(dbLogs[0]?.createdAt, '2026-10-25T05:00:00.000Z');
    assert.equal(dbLogs[0]?.expiresAt, '2026-11-01T05:00:00.000Z');

    const telemetry: OperationalTelemetryDto = await repo.getOperationalTelemetryFromDb(now);
    assert.equal(telemetry.windowDays, 7);
    assert.equal(telemetry.totalAuditEvents, 15);
    assert.equal(telemetry.totalPatchAttempts, 10);
    assert.equal(telemetry.updatedCount, 8);
    assert.equal(telemetry.conflictCount, 2);
    assert.equal(telemetry.conflictRate, 0.2);
    assert.equal(telemetry.conflictRatePercent, 20);
    assert.equal(telemetry.adr001Threshold, ADR_001_CONFLICT_RATE_THRESHOLD);
    assert.equal(telemetry.adr001ReviewTriggered, true);
    assert.equal(telemetry.generatedAt, now.toISOString());

    // 4g. purgeExpiredAuditLogs() executes SQL DELETE and returns rowCount
    const purged = await repo.purgeExpiredAuditLogs(now);
    assert.equal(purged, 7);
  });

  it('5. createPostgresStorage() runs migrations, seeds users before model when seedDefaults:true, and enforces config validation', async () => {
    await assert.rejects(
      () => createPostgresStorage({}),
      /requires either a non-empty databaseUrl or an executor/,
    );

    const mock = createFakePool(async () => ({ rows: [], rowCount: 1 }));
    const executor = new PgSqlExecutor(mock.pool);
    const bundle = await createPostgresStorage({
      executor,
      runMigrations: true,
      seedDefaults: true,
    });

    assert.deepEqual(bundle.appliedMigrations, ALL_MIGRATIONS);
    const sqlStatements = mock.queries.map((q) => q.sql);
    const firstUserSeedIdx = sqlStatements.findIndex((s) => s.startsWith('INSERT INTO users'));
    const modelSeedIdx = sqlStatements.findIndex((s) => s.startsWith('INSERT INTO models'));
    assert.ok(firstUserSeedIdx >= 0, 'default users should be seeded');
    assert.ok(modelSeedIdx > firstUserSeedIdx, 'default users must be seeded before default model FK');

    await bundle.close();
    assert.equal(mock.getEndCalls(), 1);
  });

  it('6. Infra seed GLB & docker-compose.yml provide valid minimal glTF 2.0 binary and full migrations mount', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const seedScriptPath = path.join(repoRoot, 'infra/scripts/seed-minio-demo.mjs');
    const seedGlbPath = path.join(repoRoot, 'infra/seed/turbine_housing_v1.glb');
    const composePath = path.join(repoRoot, 'infra/docker-compose.yml');

    const { buildMinimalDemoGlb } = await import(pathToFileURL(seedScriptPath).href);
    const generated = buildMinimalDemoGlb() as Buffer;
    const onDisk = await readFile(seedGlbPath);

    assert.equal(Buffer.compare(generated, onDisk), 0, 'infra/seed/turbine_housing_v1.glb must match generator');
    assert.equal(
      Buffer.byteLength(onDisk),
      POSTGRES_SEED_MODEL_FILE_SIZE,
      'POSTGRES_SEED_MODEL_FILE_SIZE must match actual infra/seed/turbine_housing_v1.glb byte length',
    );
    assert.equal(
      createHash('sha256').update(onDisk).digest('hex'),
      POSTGRES_SEED_MODEL_FILE_HASH,
      'POSTGRES_SEED_MODEL_FILE_HASH must match actual infra/seed/turbine_housing_v1.glb SHA-256 digest',
    );
    assert.equal(Buffer.byteLength(generated), POSTGRES_SEED_MODEL_FILE_SIZE);
    assert.equal(createHash('sha256').update(generated).digest('hex'), POSTGRES_SEED_MODEL_FILE_HASH);
    assert.equal(onDisk.readUInt32LE(0), 0x46546c67, 'GLB magic must be glTF');
    assert.equal(onDisk.readUInt32LE(4), 2, 'GLB version must be 2');
    assert.equal(onDisk.readUInt32LE(8), onDisk.length, 'GLB header length must match byte length');

    const jsonChunkLen = onDisk.readUInt32LE(12);
    assert.equal(onDisk.readUInt32LE(16), 0x4e4f534a, 'chunk 0 must be JSON');
    const gltfJson = JSON.parse(onDisk.subarray(20, 20 + jsonChunkLen).toString('utf8')) as {
      asset: { version: string };
      meshes: Array<{ name: string }>;
    };
    assert.equal(gltfJson.asset.version, '2.0');
    assert.equal(gltfJson.meshes[0]?.name, 'TurbineHousing_Demo');

    const composeYaml = await readFile(composePath, 'utf8');
    assert.ok(
      composeYaml.includes('../apps/api/src/db/migrations:/docker-entrypoint-initdb.d:ro'),
      'Postgres must mount the full migrations directory',
    );
    assert.ok(
      composeYaml.includes('local/models/models/model-gltf-01/turbine_housing_v1.glb'),
      'minio-init must seed legacy in-memory model path',
    );
    assert.ok(
      composeYaml.includes(`local/models/models/${POSTGRES_SEED_MODEL_ID}/turbine_housing_v1.glb`),
      'minio-init must seed Postgres UUID model path',
    );
  });

  it('7. SpriterApiApplication with injected Postgres storage delegates /metrics to SQL telemetry, maps 23505 register race to 409, and runs onClose', async () => {
    const leadUser = getDefaultPostgresSeedUsers()[0]!;
    let telemetryQueryCount = 0;
    let simulateDbOutageOnInsert = false;

    const mock = createFakePool(async (sql, params) => {
      const normalized = normalizeSql(sql);

      if (normalized.includes('FROM operational_audit_logs') && normalized.includes('FILTER (WHERE outcome')) {
        telemetryQueryCount++;
        return {
          rows: [
            {
              total_audit_events: 25,
              updated_count: 18,
              conflict_count: 2,
              invariant_violation_count: 0,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.startsWith('SELECT id, email, name, avatar_url, role, password_hash, created_at FROM users WHERE LOWER(email)')) {
        const email = params?.[0];
        if (email === leadUser.email) {
          return {
            rows: [
              {
                id: leadUser.id,
                email: leadUser.email,
                name: leadUser.name,
                avatar_url: null,
                role: leadUser.role,
                password_hash: leadUser.password_hash,
                created_at: new Date(leadUser.created_at),
              },
            ],
            rowCount: 1,
          };
        }
        // Return empty during register() pre-check to simulate a concurrent insert race hitting SQL 23505
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT id, email, name, avatar_url, role, password_hash, created_at FROM users WHERE id')) {
        if (params?.[0] === leadUser.id) {
          return {
            rows: [
              {
                id: leadUser.id,
                email: leadUser.email,
                name: leadUser.name,
                avatar_url: null,
                role: leadUser.role,
                password_hash: leadUser.password_hash,
                created_at: new Date(leadUser.created_at),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('INSERT INTO users')) {
        if (simulateDbOutageOnInsert) {
          throw new Error('ECONNREFUSED: PostgreSQL unavailable');
        }
        throw makePgError(
          '23505',
          'duplicate key value violates unique constraint "users_email_key"',
          'users_email_key',
        );
      }

      return { rows: [], rowCount: 1 };
    });

    const executor = new PgSqlExecutor(mock.pool);
    const storage = await createPostgresStorage({
      executor,
      runMigrations: false,
      seedDefaults: false,
    });

    const fixedNow = new Date('2026-12-20T04:00:00.000Z');
    const app = new SpriterApiApplication({
      clock: { now: () => fixedNow },
      annotationRepo: storage.annotationRepo,
      userRepo: storage.userRepo,
      modelRepo: storage.modelRepo,
      internalAdminToken: 'pg-ops-token-2026',
      onClose: () => storage.close(),
    });

    // 7a. GET /metrics via X-Internal-Token delegates to SQL telemetry (not empty in-RAM array)
    const internalMetricsRes = await app.handleRequest({
      method: 'GET',
      path: '/metrics',
      headers: { internalToken: 'pg-ops-token-2026' },
    });
    assert.equal(internalMetricsRes.statusCode, 200);
    const internalBody = internalMetricsRes.body as OperationalTelemetryDto;
    assert.equal(internalBody.totalAuditEvents, 25);
    assert.equal(internalBody.totalPatchAttempts, 20);
    assert.equal(internalBody.updatedCount, 18);
    assert.equal(internalBody.conflictCount, 2);
    assert.equal(internalBody.conflictRatePercent, 10);
    assert.equal(internalBody.adr001ReviewTriggered, true);
    assert.equal(internalBody.generatedAt, fixedNow.toISOString());
    assert.equal(telemetryQueryCount, 1);

    // 7b. GET /api/v1/metrics via PROJECT_LEAD Bearer JWT also delegates to SQL telemetry
    const loginRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: leadUser.email, password: 'SpriterLead#2026' },
    });
    assert.equal(loginRes.statusCode, 200);
    const leadToken = (loginRes.body as { accessToken: string }).accessToken;

    const jwtMetricsRes = await app.handleRequest({
      method: 'GET',
      path: '/api/v1/metrics',
      headers: { authorization: `Bearer ${leadToken}` },
    });
    assert.equal(jwtMetricsRes.statusCode, 200);
    assert.equal((jwtMetricsRes.body as OperationalTelemetryDto).conflictCount, 2);
    assert.equal(telemetryQueryCount, 2);

    // 7c. Concurrent duplicate-email race (findByEmail -> undefined, INSERT -> 23505) returns 409 EMAIL_ALREADY_EXISTS
    const dupRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/register',
      body: {
        email: 'race-duplicate@spriter.local',
        name: 'Race Duplicate',
        password: 'StrongPassword#2026',
      },
    });
    assert.equal(dupRes.statusCode, 409);
    assert.equal((dupRes.body as { errorCode: string }).errorCode, 'EMAIL_ALREADY_EXISTS');

    // 7d. Non-23505 persistence errors still propagate cleanly (not swallowed as 409)
    simulateDbOutageOnInsert = true;
    await assert.rejects(
      () =>
        app.authService.register({
          email: 'outage-test@spriter.local',
          name: 'Outage Test',
          password: 'StrongPassword#2026',
        }),
      /ECONNREFUSED/,
    );

    // 7e. app.close() invokes onClose -> storage.close() idempotently
    await app.close();
    await app.close();
    assert.equal(mock.getEndCalls(), 1);
  });

  it('8. startSpriterServerWithStorage() wires Postgres executor over HTTP, serves SQL /metrics & 409 register race, and closes pool cleanly', async () => {
    const mock = createFakePool(async (sql) => {
      const normalized = normalizeSql(sql);
      if (normalized.includes('FROM operational_audit_logs') && normalized.includes('FILTER (WHERE outcome')) {
        return {
          rows: [
            {
              total_audit_events: 12,
              updated_count: 9,
              conflict_count: 1,
              invariant_violation_count: 0,
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.startsWith('SELECT id, email, name, avatar_url, role, password_hash, created_at FROM users')) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('INSERT INTO users')) {
        throw makePgError('23505', 'duplicate key on email', 'users_email_key');
      }
      return { rows: [], rowCount: 1 };
    });

    const executor = new PgSqlExecutor(mock.pool);
    let executorCloseCalls = 0;
    const origExecutorClose = executor.close.bind(executor);
    executor.close = async () => {
      executorCloseCalls += 1;
      return origExecutorClose();
    };
    const started = await startSpriterServerWithStorage(0, {
      executor,
      runMigrations: true,
      seedDefaults: false,
      internalAdminToken: 'server-pg-token-2026',
    });

    try {
      assert.equal(started.storageMode, 'postgres');
      assert.ok(started.storage);
      assert.deepEqual(started.storage.appliedMigrations, ALL_MIGRATIONS);

      await new Promise<void>((resolve) => {
        if (started.server.listening) resolve();
        else started.server.once('listening', () => resolve());
      });
      const port = (started.server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);

      const metricsRes = await fetch(`${baseUrl}/metrics`, {
        headers: { 'X-Internal-Token': 'server-pg-token-2026' },
      });
      assert.equal(metricsRes.status, 200);
      const metricsBody = (await metricsRes.json()) as OperationalTelemetryDto;
      assert.equal(metricsBody.totalAuditEvents, 12);
      assert.equal(metricsBody.conflictRatePercent, 10);
      assert.equal(metricsBody.adr001ReviewTriggered, true);

      const registerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'http-race@spriter.local',
          name: 'HTTP Race User',
          password: 'StrongPassword#2026',
        }),
      });
      assert.equal(registerRes.status, 409);
      const registerBody = (await registerRes.json()) as { errorCode: string };
      assert.equal(registerBody.errorCode, 'EMAIL_ALREADY_EXISTS');
    } finally {
      await started.close();
      await started.close();
    }

    assert.equal(mock.getEndCalls(), 1, 'server close() must end pg.Pool exactly once');
    assert.equal(executorCloseCalls, 1, 'server close() must invoke executor.close() exactly once (no double storage.close)');

    // Also verify explicit empty databaseUrl falls back cleanly to in-memory storage mode
    const memStarted = await startSpriterServerWithStorage(0, { databaseUrl: '' });
    try {
      assert.equal(memStarted.storageMode, 'memory');
      assert.equal(memStarted.storage, undefined);
    } finally {
      await memStarted.close();
    }
  });

  it('9. PostgresAnnotationRepository.bulkReplaceOrInsert & HTTP /import reject non-UUID IDs (22P02) and unknown user FKs (23503) with 422 IMPORT_VALIDATION_FAILED', async () => {
    const leadUser = getDefaultPostgresSeedUsers()[0]!;
    const unknownUserUuid = '00000000-0000-4000-8000-000000009999';
    const validAnnUuid = '00000000-0000-4000-8000-000000004401';
    const validCmtUuid = '00000000-0000-4000-8000-000000004402';
    let forcePgErrorOnInsert: Error | null = null;
    const executedSql: string[] = [];

    const mock = createFakePool(async (sql, params) => {
      const normalized = normalizeSql(sql);
      executedSql.push(normalized);

      if (normalized.startsWith('SELECT id, name, file_hash FROM models')) {
        if (params?.[0] === POSTGRES_SEED_MODEL_ID) {
          return {
            rows: [
              {
                id: POSTGRES_SEED_MODEL_ID,
                name: 'turbine_housing_v1.glb',
                file_hash: POSTGRES_SEED_MODEL_FILE_HASH,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT id, email, name, avatar_url, role, password_hash, created_at FROM users WHERE LOWER(email)')) {
        if (params?.[0] === leadUser.email) {
          return {
            rows: [
              {
                id: leadUser.id,
                email: leadUser.email,
                name: leadUser.name,
                avatar_url: null,
                role: leadUser.role,
                password_hash: leadUser.password_hash,
                created_at: new Date(leadUser.created_at),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT id, email, name, avatar_url, role, password_hash, created_at FROM users WHERE id')) {
        if (params?.[0] === leadUser.id) {
          return {
            rows: [
              {
                id: leadUser.id,
                email: leadUser.email,
                name: leadUser.name,
                avatar_url: null,
                role: leadUser.role,
                password_hash: leadUser.password_hash,
                created_at: new Date(leadUser.created_at),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT a.id, a.model_id')) {
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith('SELECT id FROM users WHERE id = ANY($1::uuid[])')) {
        const requested = (params?.[0] as string[]) ?? [];
        const existing = requested.filter((id) => id.toLowerCase() === leadUser.id.toLowerCase());
        return { rows: existing.map((id) => ({ id })), rowCount: existing.length };
      }

      if (normalized.startsWith('INSERT INTO annotations') && forcePgErrorOnInsert) {
        const err = forcePgErrorOnInsert;
        forcePgErrorOnInsert = null;
        throw err;
      }

      return { rows: [], rowCount: 1 };
    });

    const executor = new PgSqlExecutor(mock.pool);
    const storage = await createPostgresStorage({
      executor,
      runMigrations: false,
      seedDefaults: false,
    });

    const app = new SpriterApiApplication({
      annotationRepo: storage.annotationRepo,
      userRepo: storage.userRepo,
      modelRepo: storage.modelRepo,
    });

    const loginRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: leadUser.email, password: 'SpriterLead#2026' },
    });
    assert.equal(loginRes.statusCode, 200);
    const leadBearer = `Bearer ${(loginRes.body as { accessToken: string }).accessToken}`;

    const makeExportPayload = (annotations: ExportFileV1['annotations']): ExportFileV1 => ({
      schemaVersion: '1.0',
      exportedAt: '2026-12-20T04:00:00.000Z',
      modelMeta: {
        name: 'turbine_housing_v1.glb',
        fileHash: POSTGRES_SEED_MODEL_FILE_HASH,
      },
      annotations,
    });

    // 9a. Legacy in-memory non-UUID IDs (`ann-1`, `user-ui-hieu`, `cmt-1`) -> 422 IMPORT_VALIDATION_FAILED (INVALID_UUID) without touching transaction
    executedSql.length = 0;
    const legacyImportRes = await app.handleRequest({
      method: 'POST',
      path: `/api/v1/models/${POSTGRES_SEED_MODEL_ID}/import`,
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: makeExportPayload([
          {
            id: 'ann-1',
            modelId: POSTGRES_SEED_MODEL_ID,
            authorId: 'user-ui-hieu',
            status: 'OPEN',
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
            comments: [
              {
                id: 'cmt-1',
                authorId: 'user-ui-hieu',
                content: 'Legacy in-memory comment id.',
                createdAt: '2026-12-20T04:00:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T04:00:00.000Z',
          },
        ]),
      },
    });
    assert.equal(legacyImportRes.statusCode, 422);
    assert.equal((legacyImportRes.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
    const legacyErrors = (legacyImportRes.body as any).itemErrors as Array<{
      index: number;
      annotationId: string;
      reasonCode: string;
    }>;
    assert.ok(legacyErrors.length >= 4);
    assert.ok(legacyErrors.every((e) => e.reasonCode === 'INVALID_UUID' && e.annotationId === 'ann-1'));
    assert.equal(
      executedSql.some((s) => s === 'BEGIN'),
      false,
      'UUID pre-validation must abort before opening a DB transaction',
    );

    // 9b. Valid UUIDs referencing a non-existent user UUID -> 422 IMPORT_VALIDATION_FAILED (UNKNOWN_AUTHOR_ID) + ROLLBACK + 0 INSERTs
    executedSql.length = 0;
    const unknownAuthorRes = await app.handleRequest({
      method: 'POST',
      path: `/api/v1/models/${POSTGRES_SEED_MODEL_ID}/import`,
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: makeExportPayload([
          {
            id: validAnnUuid,
            modelId: POSTGRES_SEED_MODEL_ID,
            authorId: unknownUserUuid,
            status: 'OPEN',
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
            comments: [
              {
                id: validCmtUuid,
                authorId: unknownUserUuid,
                content: 'Comment from unknown author UUID.',
                createdAt: '2026-12-20T04:00:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T04:00:00.000Z',
          },
        ]),
      },
    });
    assert.equal(unknownAuthorRes.statusCode, 422);
    assert.equal((unknownAuthorRes.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
    const fkErrors = (unknownAuthorRes.body as any).itemErrors as Array<{
      index: number;
      annotationId: string;
      reasonCode: string;
    }>;
    assert.equal(fkErrors.length, 2);
    assert.ok(fkErrors.every((e) => e.reasonCode === 'UNKNOWN_AUTHOR_ID' && e.annotationId === validAnnUuid));
    assert.ok(executedSql.includes('ROLLBACK'), 'missing user FK must roll back transaction');
    assert.equal(
      executedSql.some((s) => s.startsWith('INSERT INTO annotations')),
      false,
      'must not attempt INSERT INTO annotations when author check fails',
    );

    // 9c. Defense-in-depth catch: concurrent PG 23503 or 22P02 during INSERT wraps cleanly into ImportPersistenceValidationError -> 422
    forcePgErrorOnInsert = makePgError('23503', 'insert or update on table "annotations" violates foreign key constraint');
    const raceFkRes = await app.handleRequest({
      method: 'POST',
      path: `/api/v1/models/${POSTGRES_SEED_MODEL_ID}/import`,
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: makeExportPayload([
          {
            id: validAnnUuid,
            modelId: POSTGRES_SEED_MODEL_ID,
            authorId: leadUser.id,
            status: 'OPEN',
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
            comments: [],
            updatedAt: '2026-12-20T04:00:00.000Z',
          },
        ]),
      },
    });
    assert.equal(raceFkRes.statusCode, 422);
    assert.equal((raceFkRes.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
    assert.equal((raceFkRes.body as any).itemErrors[0].reasonCode, 'UNKNOWN_AUTHOR_ID');

    forcePgErrorOnInsert = makePgError('22P02', 'invalid input syntax for type uuid');
    await assert.rejects(
      () =>
        storage.annotationRepo.bulkReplaceOrInsert(
          POSTGRES_SEED_MODEL_ID,
          [
            {
              id: validAnnUuid,
              model_id: POSTGRES_SEED_MODEL_ID,
              author_id: leadUser.id,
              status: 'OPEN',
              version: 1,
              position: [0, 1, 0],
              normal: [0, 1, 0],
              camera_state: { position: [2, 2, 2], target: [0, 1, 0] },
              comments: [],
              updated_at: '2026-12-20T04:00:00.000Z',
            },
          ],
          [],
        ),
      (err: unknown) =>
        err instanceof ImportPersistenceValidationError &&
        err.itemErrors[0]?.reasonCode === 'INVALID_UUID',
    );

    await storage.close();
  });

  it('10. PostgresAnnotationRepository.bulkReplaceOrInsert rejects reused/foreign comment IDs and upserts same-annotation comments instead of silently skipping them', async () => {
    const annA = '00000000-0000-4000-8000-000000005501';
    const annB = '00000000-0000-4000-8000-000000005502';
    const foreignAnn = '00000000-0000-4000-8000-000000005503';
    const cmtId = '00000000-0000-4000-8000-00000000abcd';
    let storedOwner: string | null = null;
    let commentUpsertRowCount = 1;

    const mock = createFakePool(async (sql, params) => {
      const normalized = normalizeSql(sql);
      if (normalized.startsWith('SELECT id FROM users')) {
        return { rows: [{ id: POSTGRES_SEED_LEAD_ID }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT id, annotation_id FROM comments WHERE id = ANY($1::uuid[])')) {
        const rows = storedOwner ? [{ id: cmtId, annotation_id: storedOwner }] : [];
        return { rows, rowCount: rows.length };
      }
      if (normalized.startsWith('INSERT INTO comments')) {
        return { rows: [], rowCount: commentUpsertRowCount };
      }
      return { rows: [], rowCount: params ? 1 : 0 };
    });
    const repo = new PostgresAnnotationRepository(new PgSqlExecutor(mock.pool));

    const makeRecord = (
      id: string,
      comments: Array<{ id: string; content: string }>,
    ): InternalDbAnnotationRecord => ({
      id,
      model_id: POSTGRES_SEED_MODEL_ID,
      author_id: POSTGRES_SEED_LEAD_ID,
      status: 'RESOLVED',
      version: 2,
      position: [0, 1, 0],
      normal: [0, 1, 0],
      comments: comments.map((c) => ({
        ...c,
        authorId: POSTGRES_SEED_LEAD_ID,
        createdAt: '2026-12-20T04:00:00.000Z',
      })),
      updated_at: '2026-12-20T04:00:00.000Z',
    });
    const long = 'Comment long enough to resolve.';
    const executed = (prefix: string) => mock.queries.filter((q) => q.sql.startsWith(prefix));
    const importErrors = async (records: InternalDbAnnotationRecord[]) => {
      mock.queries.length = 0;
      try {
        await repo.bulkReplaceOrInsert(POSTGRES_SEED_MODEL_ID, records, []);
      } catch (err) {
        assert.ok(err instanceof ImportPersistenceValidationError, String(err));
        return err.itemErrors.map((e) => [e.index, e.annotationId, e.reasonCode]);
      }
      return [];
    };

    // 10a. Same comment ID on two annotations of one batch (UUIDs compare case-insensitively) -> rejected before BEGIN
    assert.deepEqual(
      await importErrors([
        makeRecord(annA, [{ id: cmtId, content: long }]),
        makeRecord(annB, [{ id: cmtId.toUpperCase(), content: long }]),
      ]),
      [[1, annB, 'DUPLICATE_COMMENT_ID']],
    );
    assert.equal(executed('BEGIN').length, 0);

    // 10b. Same comment ID twice on ONE annotation: the last upsert would win and could persist the short text
    assert.deepEqual(
      await importErrors([
        makeRecord(annA, [
          { id: cmtId, content: long },
          { id: cmtId, content: 'short' },
        ]),
      ]),
      [[0, annA, 'DUPLICATE_COMMENT_ID']],
    );
    assert.equal(executed('BEGIN').length, 0);

    // 10c. Comment ID already stored under another annotation -> rolled back before any INSERT
    storedOwner = foreignAnn;
    assert.deepEqual(
      await importErrors([
        makeRecord(annB, []),
        makeRecord(annA, [{ id: cmtId.toUpperCase(), content: long }]),
      ]),
      [[1, annA, 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION']],
    );
    assert.equal(executed('ROLLBACK').length, 1);
    assert.equal(executed('INSERT').length, 0);

    // 10d. Comment ID already stored under the SAME annotation -> guarded DO UPDATE, one ownership query, commit
    storedOwner = annA;
    assert.deepEqual(await importErrors([makeRecord(annA, [{ id: cmtId, content: long }])]), []);
    assert.equal(executed('SELECT id, annotation_id FROM comments').length, 1);
    const upsert = executed('INSERT INTO comments')[0];
    assert.ok(upsert);
    assert.match(
      upsert.sql,
      /ON CONFLICT \(id\) DO UPDATE SET .*content = EXCLUDED\.content.* WHERE comments\.annotation_id = EXCLUDED\.annotation_id$/,
    );
    assert.equal(executed('COMMIT').length, 1);
    // Stale comments go only after the version guard passed, scoped to this annotation and the final thread
    const order = ['INSERT INTO annotations', 'DELETE FROM comments', 'INSERT INTO comments'].map((prefix) =>
      mock.queries.findIndex((q) => q.sql.startsWith(prefix)),
    );
    assert.ok(order[0]! >= 0 && order[0]! < order[1]! && order[1]! < order[2]!, String(order));
    const staleDelete = mock.queries[order[1]!]!;
    assert.equal(
      staleDelete.sql,
      'DELETE FROM comments WHERE annotation_id = $1::uuid AND NOT (id = ANY($2::uuid[]))',
    );
    assert.deepEqual(staleDelete.params, [annA, [cmtId]]);

    // 10e. Ownership race after the pre-check: the guarded upsert touches 0 rows -> rolled back
    storedOwner = null;
    commentUpsertRowCount = 0;
    assert.deepEqual(await importErrors([makeRecord(annA, [{ id: cmtId, content: long }])]), [
      [0, annA, 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION'],
    ]);
    assert.equal(executed('ROLLBACK').length, 1);
    assert.equal(executed('COMMIT').length, 0);
  });

  it('11. PostgresModelRevisionRepository maps joined rows, guards UUIDs, and saves a revision with its links in one transaction', async () => {
    const [modelId, sourceModelId, annA, annB, srcA, srcB] = Array.from({ length: 6 }, () => randomUUID());
    let links: unknown[] = [];
    let linkInsertError: Error | undefined;
    const mock = createFakePool(async (sql) => {
      if (sql.includes('MAX(revision_number)')) return { rows: [{ max_revision: '4' }], rowCount: 1 };
      if (sql.includes('INSERT INTO model_revision_annotations') && linkInsertError) throw linkInsertError;
      if (sql.includes('FROM model_revisions r')) {
        return {
          rows: [
            {
              id: annA,
              model_id: modelId,
              source_model_id: null,
              revision_number: 2,
              scope: 'ANNOTATIONS',
              summary: 'Fix',
              author_id: POSTGRES_SEED_LEAD_ID,
              author_name: 'Lead',
              created_at: new Date('2026-12-20T00:00:00.000Z'),
              links,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const repo = new PostgresModelRevisionRepository(new PgSqlExecutor(mock.pool));

    // Non-UUID ids never reach PostgreSQL.
    assert.deepEqual(await repo.listByModel('model-gltf-01'), []);
    assert.equal(await repo.getMaxRevisionNumber(['model-gltf-01']), 0);
    assert.equal(mock.queries.length, 0);

    assert.equal(await repo.getMaxRevisionNumber([modelId!, 'bad', sourceModelId!]), 4);
    assert.deepEqual(mock.queries[0]?.params, [[modelId, sourceModelId]]);

    links = [
      { annotationId: annA, sourceAnnotationId: srcA },
      { annotationId: annB, sourceAnnotationId: srcB },
    ];
    const [mapped] = await repo.listByModel(modelId!);
    assert.deepEqual(mapped, {
      id: annA,
      model_id: modelId,
      revision_number: 2,
      scope: 'ANNOTATIONS',
      summary: 'Fix',
      author_id: POSTGRES_SEED_LEAD_ID,
      author_name: 'Lead',
      addressed_annotation_ids: [annA, annB],
      source_annotation_ids: [srcA, srcB],
      created_at: '2026-12-20T00:00:00.000Z',
    });
    assert.match(mock.queries.at(-1)!.sql, /LEFT JOIN users u ON u\.id = r\.author_id/);

    // One deleted source annotation makes the index pairing incomplete, so it is left out.
    links = [
      { annotationId: annA, sourceAnnotationId: null },
      { annotationId: annB, sourceAnnotationId: srcB },
    ];
    const [partial] = await repo.listByModel(modelId!);
    assert.deepEqual(partial?.addressed_annotation_ids, [annA, annB]);
    assert.equal('source_annotation_ids' in partial!, false);

    const record: InternalDbModelRevisionRecord = {
      id: randomUUID(),
      model_id: modelId!,
      source_model_id: sourceModelId!,
      revision_number: 5,
      scope: 'ANNOTATIONS',
      summary: 'Fix',
      author_id: POSTGRES_SEED_LEAD_ID,
      addressed_annotation_ids: [annA!, annB!],
      created_at: '2026-12-20T00:00:00.000Z',
    };
    mock.queries.length = 0;
    await repo.save(record);
    assert.deepEqual(
      mock.queries.map((q) => [q.onClient, q.sql.split(' ').slice(0, 3).join(' ')]),
      [
        [true, 'BEGIN'],
        [true, 'INSERT INTO model_revisions'],
        [true, 'INSERT INTO model_revision_annotations'],
        [true, 'COMMIT'],
      ],
    );
    assert.deepEqual(mock.queries[2]?.params, [record.id, [annA, annB], [null, null]]);

    mock.queries.length = 0;
    await assert.rejects(() => repo.save({ ...record, addressed_annotation_ids: ['ann-1'] }), /invalid UUID/);
    await assert.rejects(() => repo.save({ ...record, source_annotation_ids: [srcA!] }), /match/);
    assert.equal(mock.queries.length, 0);

    linkInsertError = makePgError('23503', 'fk', 'model_revision_annotations_annotation_id_fkey');
    await assert.rejects(() => repo.save(record), RevisionAnnotationMissingError);
    assert.equal(mock.queries.at(-1)?.sql, 'ROLLBACK');
  });
});

// ============================================================================
// PART B — Live PostgreSQL 16 Integration Suite (Runs Automatically When DATABASE_URL Is Set)
// ============================================================================
describe(
  '@spriter/api — Live PostgreSQL 16 Integration Suite (Part B: DATABASE_URL)',
  { skip: !process.env.DATABASE_URL },
  () => {
    let storage: PostgresStorageBundle;
    const testUserIds: string[] = [];
    const testModelIds: string[] = [];
    const testEventIds: string[] = [];

    before(async () => {
      storage = await createPostgresStorage({
        databaseUrl: process.env.DATABASE_URL!,
        runMigrations: true,
        seedDefaults: true,
      });
    });

    after(async () => {
      if (!storage) return;
      try {
        if (testEventIds.length > 0) {
          await storage.executor.query(
            `DELETE FROM operational_audit_logs WHERE event_id = ANY($1::varchar[])`,
            [testEventIds],
          );
        }
        if (testModelIds.length > 0) {
          await storage.executor.query(`DELETE FROM models WHERE id = ANY($1::uuid[])`, [testModelIds]);
        }
        if (testUserIds.length > 0) {
          await storage.executor.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [testUserIds]);
        }
      } finally {
        await storage.close();
      }
    });

    it('1. Applies migrations & seeds idempotently and enforces PostgresUserRepository CRUD + 23505 + invalid-UUID guard', async () => {
      // Re-running migrations and default seeds must be 100% idempotent
      const reApplied = await storage.executor.runMigrations();
      assert.deepEqual(reApplied, ALL_MIGRATIONS);
      await storage.userRepo.seedDefaultUsers();
      await storage.modelRepo.seedDefaultModel();

      const seededLead = await storage.userRepo.findById(POSTGRES_SEED_LEAD_ID);
      assert.ok(seededLead);
      assert.equal(seededLead.email, 'lead@spriter.local');
      assert.equal(seededLead.role, 'PROJECT_LEAD');
      assert.equal(typeof seededLead.created_at, 'string');

      // Invalid UUID returns undefined cleanly (no 22P02 error)
      assert.equal(await storage.userRepo.findById('not-a-valid-uuid'), undefined);

      // Insert fresh user + case-insensitive lookup + duplicate 23505 handling
      const uid = randomUUID();
      testUserIds.push(uid);
      const email = `pg-test-${uid.slice(0, 8)}@spriter.local`;
      await storage.userRepo.insert({
        id: uid,
        email,
        name: 'Live PG Reviewer',
        role: 'REVIEWER',
        password_hash: 'scrypt$0011223344556677$aabbccdd',
        created_at: new Date('2026-12-20T01:00:00.000Z').toISOString(),
      });

      const byEmail = await storage.userRepo.findByEmail(email.toUpperCase());
      assert.ok(byEmail);
      assert.equal(byEmail.id, uid);
      assert.equal(byEmail.name, 'Live PG Reviewer');

      await assert.rejects(
        () =>
          storage.userRepo.insert({
            id: randomUUID(),
            email,
            name: 'Duplicate Email',
            role: 'REVIEWER',
            password_hash: 'scrypt$0011223344556677$aabbccdd',
            created_at: new Date('2026-12-20T01:01:00.000Z').toISOString(),
          }),
        (err: unknown) => err instanceof DuplicateUserEmailError && err.pgCode === '23505',
      );
    });

    it('2. PostgresModelRepository persists >32-bit BIGINT file_size as JS number and handles UPLOAD_PENDING -> READY upsert', async () => {
      const modelId = randomUUID();
      testModelIds.push(modelId);

      await storage.modelRepo.save({
        id: modelId,
        name: 'live_pg_turbine.glb',
        storage_key: `models/${modelId}/live_pg_turbine.glb`,
        file_size: 3_500_000_000, // exceeds 32-bit INT4 -> verifies BIGINT coercion
        file_hash: 'b'.repeat(64),
        status: 'UPLOAD_PENDING',
        uploaded_by: POSTGRES_SEED_LEAD_ID,
        created_at: '2026-12-20T01:10:00.000Z',
      });

      // Not READY yet -> annotationRepo.findModelById returns undefined
      assert.equal(await storage.annotationRepo.findModelById(modelId), undefined);

      // Confirm -> READY upsert
      await storage.modelRepo.save({
        id: modelId,
        name: 'live_pg_turbine.glb',
        storage_key: `models/${modelId}/live_pg_turbine.glb`,
        file_size: 3_500_000_000,
        file_hash: 'b'.repeat(64),
        status: 'READY',
        uploaded_by: POSTGRES_SEED_LEAD_ID,
        created_at: '2026-12-20T01:10:00.000Z',
      });

      const found = await storage.modelRepo.findById(modelId);
      assert.ok(found);
      assert.equal(found.status, 'READY');
      assert.equal(typeof found.file_size, 'number');
      assert.equal(found.file_size, 3_500_000_000);
      assert.equal(typeof found.created_at, 'string');
      assert.equal(await storage.modelRepo.findById('model-gltf-01'), undefined);

      const readyMeta = await storage.annotationRepo.findModelById(modelId);
      assert.ok(readyMeta);
      assert.equal(readyMeta.fileHash, 'b'.repeat(64));
    });

    it('3. Live PostgreSQL 16 OCC race (25 concurrent updateIfVersion calls -> 1 winner, 24 conflicts, 0 lost updates), joins, pagination, bulkReplaceOrInsert, deleteById, and SQL telemetry/purge', async () => {
      const modelId = randomUUID();
      const otherModelId = randomUUID();
      testModelIds.push(modelId, otherModelId);

      for (const mid of [modelId, otherModelId]) {
        await storage.modelRepo.save({
          id: mid,
          name: `${mid}.glb`,
          storage_key: `models/${mid}/mesh.glb`,
          file_size: 2048,
          file_hash: 'c'.repeat(64),
          status: 'READY',
          uploaded_by: POSTGRES_SEED_LEAD_ID,
          created_at: '2026-12-20T02:00:00.000Z',
        });
      }

      const baseNow = new Date('2026-12-20T02:00:00.000Z');
      const expires = new Date(baseNow.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const makeAudit = (
        annotationId: string,
        outcome: OperationalAuditLogEntry['outcome'] | 'DELETED',
        expectedVersion: number,
        actualVersion: number,
        actorId = POSTGRES_SEED_LEAD_ID,
      ): OperationalAuditLogEntry => {
        const eventId = `pg-live-${randomUUID()}`;
        testEventIds.push(eventId);
        return {
          eventId,
          annotationId,
          actorId,
          outcome: outcome as OperationalAuditLogEntry['outcome'],
          expectedVersion,
          actualVersion,
          createdAt: baseNow.toISOString(),
          expiresAt: expires,
        };
      };

      // 3a. Insert annotation + initial comment by Hieu, then add comment by Huy -> verify LEFT JOIN author_name + authorName
      const hotspotId = randomUUID();
      const initialRec: InternalDbAnnotationRecord = {
        id: hotspotId,
        model_id: modelId,
        author_id: POSTGRES_SEED_HIEU_ID,
        status: 'OPEN',
        version: 1,
        position: [1.5, 0.5, -0.25],
        normal: [0, 1, 0],
        camera_state: { position: [4, 2, 4], target: [1.5, 0.5, -0.25] },
        mesh_name: 'BladeRoot_01',
        comments: [
          {
            id: randomUUID(),
            authorId: POSTGRES_SEED_HIEU_ID,
            content: 'Observed micro-gap along turbine flange root.',
            createdAt: '2026-12-20T02:00:01.000Z',
          },
        ],
        created_at: '2026-12-20T02:00:01.000Z',
        updated_at: '2026-12-20T02:00:01.000Z',
      };
      await storage.annotationRepo.insert(initialRec, makeAudit(hotspotId, 'CREATED', 0, 1, POSTGRES_SEED_HIEU_ID));

      const commentOk = await storage.annotationRepo.updateIfVersion(
        hotspotId,
        1,
        {
          ...initialRec,
          version: 2,
          comments: [
            ...initialRec.comments,
            {
              id: randomUUID(),
              authorId: POSTGRES_SEED_HUY_ID,
              content: 'Confirmed in 3D viewport with BVH raycast inspection.',
              createdAt: '2026-12-20T02:00:02.000Z',
            },
          ],
          updated_at: '2026-12-20T02:00:02.000Z',
        },
        makeAudit(hotspotId, 'COMMENTED', 1, 2, POSTGRES_SEED_HUY_ID),
      );
      assert.equal(commentOk, true);

      const loaded = await storage.annotationRepo.findById(hotspotId);
      assert.ok(loaded);
      assert.equal(loaded.version, 2);
      assert.equal(loaded.author_name, 'Hồ Trọng Hiếu (Collab UI)');
      assert.equal(typeof loaded.created_at, 'string');
      assert.equal(typeof loaded.updated_at, 'string');
      assert.equal(loaded.comments.length, 2);
      assert.equal(loaded.comments[0]?.authorName, 'Hồ Trọng Hiếu (Collab UI)');
      assert.equal(loaded.comments[1]?.authorName, 'Hoàng Đức Huy (3D Viewport)');
      assert.equal(typeof loaded.comments[1]?.createdAt, 'string');

      // 3b. Real concurrent OCC race: 25 simultaneous updateIfVersion(v2 -> v3) on real PostgreSQL 16
      const RACE_WORKERS = 25;
      const raceResults = await Promise.all(
        Array.from({ length: RACE_WORKERS }, async (_, idx) => {
          const won = await storage.annotationRepo.updateIfVersion(
            hotspotId,
            2,
            {
              ...loaded,
              status: 'IN_PROGRESS',
              version: 3,
              updated_at: '2026-12-20T02:01:00.000Z',
            },
            makeAudit(hotspotId, 'UPDATED', 2, 3, `worker-${idx}`),
          );
          if (!won) {
            await storage.annotationRepo.appendAuditLog(
              makeAudit(hotspotId, 'CONCURRENCY_CONFLICT', 2, 3, `worker-${idx}`),
            );
          }
          return won;
        }),
      );
      const winners = raceResults.filter(Boolean).length;
      const losers = raceResults.filter((r) => !r).length;
      assert.equal(winners, 1, 'Exactly 1 concurrent CAS writer must win on PostgreSQL');
      assert.equal(losers, RACE_WORKERS - 1);

      const postRace = await storage.annotationRepo.findById(hotspotId);
      assert.equal(postRace?.version, 3);
      assert.equal(postRace?.status, 'IN_PROGRESS');

      // 3c. Cursor pagination ($4::uuid) + listVersionIndex across 5 pins on modelId
      const extraIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const aid = randomUUID();
        extraIds.push(aid);
        await storage.annotationRepo.insert(
          {
            id: aid,
            model_id: modelId,
            author_id: POSTGRES_SEED_LEAD_ID,
            status: 'OPEN',
            version: 1,
            position: [i, 0, 0],
            normal: [0, 1, 0],
            camera_state: { position: [i, 2, 5], target: [i, 0, 0] },
            comments: [],
            created_at: '2026-12-20T02:02:00.000Z',
            updated_at: '2026-12-20T02:02:00.000Z',
          },
          makeAudit(aid, 'CREATED', 0, 1),
        );
      }

      const collectedIds: string[] = [];
      let cursor: string | undefined = undefined;
      let pages = 0;
      while (true) {
        const page = await storage.annotationRepo.listByModel(modelId, { limit: 2, cursor });
        pages += 1;
        assert.equal(page.totalCount, 5);
        for (const r of page.rows) {
          assert.ok(r.author_name, 'listByModel must populate author_name via LEFT JOIN users');
          collectedIds.push(r.id);
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.equal(pages, 3);
      assert.equal(collectedIds.length, 5);
      assert.equal(new Set(collectedIds).size, 5);

      const versionIndex = await storage.annotationRepo.listVersionIndex(modelId);
      assert.equal(versionIndex.length, 5);
      assert.deepEqual(
        versionIndex.map((e) => e.id),
        collectedIds,
      );
      assert.equal(versionIndex.find((e) => e.id === hotspotId)?.version, 3);

      // Status filter, inclusive updatedAfter, and invalid UUID guards against live PostgreSQL 16
      const inProgressOnly = await storage.annotationRepo.listByModel(modelId, {
        status: 'IN_PROGRESS',
        limit: 10,
      });
      assert.equal(inProgressOnly.totalCount, 1);
      assert.equal(inProgressOnly.rows[0]?.id, hotspotId);

      const updatedSinceExtra = await storage.annotationRepo.listByModel(modelId, {
        updatedAfter: '2026-12-20T02:02:00.000Z',
        limit: 10,
      });
      assert.equal(updatedSinceExtra.totalCount, 4);

      assert.equal(await storage.annotationRepo.findById('not-a-uuid'), undefined);
      assert.equal(await storage.annotationRepo.findModelById('not-a-uuid'), undefined);
      assert.deepEqual(await storage.annotationRepo.listVersionIndex('not-a-uuid'), []);
      assert.deepEqual(await storage.annotationRepo.findByIds(['not-a-uuid']), []);
      const liveBatch = await storage.annotationRepo.findByIds([
        hotspotId,
        extraIds[0]!,
        'not-a-uuid',
      ]);
      assert.equal(liveBatch.length, 2);
      const liveBatchHotspot = liveBatch.find((r) => r.id === hotspotId);
      assert.equal(liveBatchHotspot?.author_name, 'Hồ Trọng Hiếu (Collab UI)');
      assert.equal(liveBatchHotspot?.comments[0]?.authorName, 'Hồ Trọng Hiếu (Collab UI)');
      assert.equal(liveBatchHotspot?.comments[1]?.authorName, 'Hoàng Đức Huy (3D Viewport)');
      assert.deepEqual(await storage.annotationRepo.listByModel('not-a-uuid', { limit: 10 }), {
        rows: [],
        nextCursor: null,
        totalCount: 0,
      });
      assert.deepEqual(
        await storage.annotationRepo.listByModel(modelId, { cursor: 'not-a-uuid', limit: 10 }),
        { rows: [], nextCursor: null, totalCount: 0 },
      );

      // 3d. bulkReplaceOrInsert version guard + cross-model guard + UUID/FK guards + rollback
      const rolledBackSiblingId = randomUUID();
      await assert.rejects(
        () =>
          storage.annotationRepo.bulkReplaceOrInsert(
            modelId,
            [
              {
                id: rolledBackSiblingId,
                model_id: modelId,
                author_id: POSTGRES_SEED_LEAD_ID,
                status: 'OPEN',
                version: 1,
                position: [0, 0, 0],
                normal: [0, 1, 0],
                camera_state: { position: [0, 1, 3], target: [0, 0, 0] },
                comments: [],
                updated_at: '2026-12-20T02:03:00.000Z',
              },
              {
                ...postRace!,
                version: 2, // stale (< 3) -> triggers ON CONFLICT WHERE guard & aborts batch
                updated_at: '2026-12-20T02:03:00.000Z',
              },
            ],
            [],
          ),
        (err: unknown) => err instanceof ImportVersionGuardError && /version guard/.test(err.message),
      );
      assert.equal(
        await storage.annotationRepo.findById(rolledBackSiblingId),
        undefined,
        'failed bulkReplaceOrInsert must roll back entire transaction',
      );

      // Legacy non-UUID IDs & unknown author UUIDs throw ImportPersistenceValidationError (never raw 22P02/23503)
      await assert.rejects(
        () =>
          storage.annotationRepo.bulkReplaceOrInsert(
            modelId,
            [
              {
                id: 'ann-1',
                model_id: modelId,
                author_id: 'user-ui-hieu',
                status: 'OPEN',
                version: 1,
                position: [0, 0, 0],
                normal: [0, 1, 0],
                camera_state: { position: [0, 1, 3], target: [0, 0, 0] },
                comments: [],
                updated_at: '2026-12-20T02:03:00.000Z',
              },
            ],
            [],
          ),
        (err: unknown) =>
          err instanceof ImportPersistenceValidationError &&
          err.itemErrors.every((e) => e.reasonCode === 'INVALID_UUID'),
      );

      const unknownAuthorLiveId = randomUUID();
      await assert.rejects(
        () =>
          storage.annotationRepo.bulkReplaceOrInsert(
            modelId,
            [
              {
                id: randomUUID(),
                model_id: modelId,
                author_id: unknownAuthorLiveId,
                status: 'OPEN',
                version: 1,
                position: [0, 0, 0],
                normal: [0, 1, 0],
                camera_state: { position: [0, 1, 3], target: [0, 0, 0] },
                comments: [],
                updated_at: '2026-12-20T02:03:00.000Z',
              },
            ],
            [],
          ),
        (err: unknown) =>
          err instanceof ImportPersistenceValidationError &&
          err.itemErrors[0]?.reasonCode === 'UNKNOWN_AUTHOR_ID',
      );

      // Cross-model hijack attempt also rejected
      await assert.rejects(
        () =>
          storage.annotationRepo.bulkReplaceOrInsert(
            otherModelId,
            [
              {
                ...postRace!,
                model_id: otherModelId,
                version: 99,
                updated_at: '2026-12-20T02:03:00.000Z',
              },
            ],
            [],
          ),
        (err: unknown) => err instanceof ImportVersionGuardError && /version guard/.test(err.message),
      );

      // Valid forward bulkReplaceOrInsert succeeds
      const freshImportedId = randomUUID();
      await storage.annotationRepo.bulkReplaceOrInsert(
        modelId,
        [
          {
            ...postRace!,
            status: 'RESOLVED',
            version: 4,
            updated_at: '2026-12-20T02:04:00.000Z',
          },
          {
            id: freshImportedId,
            model_id: modelId,
            author_id: POSTGRES_SEED_LEAD_ID,
            status: 'OPEN',
            version: 1,
            position: [2, 2, 2],
            normal: [0, 1, 0],
            camera_state: { position: [4, 4, 4], target: [2, 2, 2] },
            comments: [],
            updated_at: '2026-12-20T02:04:00.000Z',
          },
        ],
        [
          makeAudit(hotspotId, 'UPDATED', 3, 4),
          makeAudit(freshImportedId, 'CREATED', 0, 1),
        ],
      );
      assert.equal((await storage.annotationRepo.findById(hotspotId))?.version, 4);
      assert.ok(await storage.annotationRepo.findById(freshImportedId));

      // 3e. deleteById with outcome 'DELETED' (verifies 0001_audit_deleted_outcome.sql CHECK)
      const deletedFirst = await storage.annotationRepo.deleteById(
        freshImportedId,
        makeAudit(freshImportedId, 'DELETED', 1, 2),
      );
      assert.equal(deletedFirst, true);
      assert.equal(await storage.annotationRepo.findById(freshImportedId), undefined);
      const deletedSecond = await storage.annotationRepo.deleteById(
        freshImportedId,
        makeAudit(freshImportedId, 'DELETED', 1, 2),
      );
      assert.equal(deletedSecond, false);

      // 3f. SQL-backed audit log listing, telemetry, and 7-day purge
      const activeLogs = await storage.annotationRepo.listAuditLogsFromDb(baseNow);
      assert.ok(activeLogs.some((l) => l.annotationId === hotspotId));

      const telemetry = await storage.annotationRepo.getOperationalTelemetryFromDb(baseNow);
      assert.ok(telemetry.updatedCount >= 2);
      assert.ok(telemetry.conflictCount >= RACE_WORKERS - 1);
      assert.equal(telemetry.adr001ReviewTriggered, true);

      // Advance clock by 8 days -> telemetry sees 0 active events for those logs & purge removes them
      const day8 = new Date(baseNow.getTime() + 8 * 24 * 60 * 60 * 1000);
      const purgedCount = await storage.annotationRepo.purgeExpiredAuditLogs(day8);
      assert.ok(purgedCount >= RACE_WORKERS + 6);
      const afterPurge = await storage.annotationRepo.getOperationalTelemetryFromDb(day8);
      assert.equal(afterPurge.totalAuditEvents, 0);
    });

    it('4. Live SpriterApiApplication over PostgreSQL 16 serves SQL /metrics and handles concurrent duplicate register (23505 -> 409)', async () => {
      const app = new SpriterApiApplication({
        annotationRepo: storage.annotationRepo,
        userRepo: storage.userRepo,
        modelRepo: storage.modelRepo,
        internalAdminToken: 'live-pg-ops-token',
      });

      const email = `live-race-${randomUUID().slice(0, 8)}@spriter.local`;
      // Fire 2 simultaneous registrations with the same email against real PostgreSQL UNIQUE constraint
      const [r1, r2] = await Promise.all([
        app.handleRequest({
          method: 'POST',
          path: '/api/v1/auth/register',
          body: { email, name: 'Concurrent User A', password: 'StrongPassword#2026' },
        }),
        app.handleRequest({
          method: 'POST',
          path: '/api/v1/auth/register',
          body: { email, name: 'Concurrent User B', password: 'StrongPassword#2026' },
        }),
      ]);

      const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);

      const created = await storage.userRepo.findByEmail(email);
      assert.ok(created);
      testUserIds.push(created.id);

      const metricsRes = await app.handleRequest({
        method: 'GET',
        path: '/metrics',
        headers: { internalToken: 'live-pg-ops-token' },
      });
      assert.equal(metricsRes.statusCode, 200);
      const metricsBody = metricsRes.body as OperationalTelemetryDto;
      assert.equal(metricsBody.windowDays, 7);
      assert.equal(typeof metricsBody.conflictRatePercent, 'number');

      // Live HTTP POST /import with legacy non-UUID IDs & unknown user UUID -> 422 (never 500)
      const leadLoginRes = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
      });
      assert.equal(leadLoginRes.statusCode, 200);
      const leadBearer = `Bearer ${(leadLoginRes.body as { accessToken: string }).accessToken}`;

      const liveInvalidUuidImport = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${POSTGRES_SEED_MODEL_ID}/import`,
        headers: { authorization: leadBearer },
        body: {
          mode: 'STRICT',
          payload: {
            schemaVersion: '1.0',
            exportedAt: '2026-12-20T04:00:00.000Z',
            modelMeta: {
              name: 'turbine_housing_v1.glb',
              fileHash: POSTGRES_SEED_MODEL_FILE_HASH,
            },
            annotations: [
              {
                id: 'ann-1',
                modelId: POSTGRES_SEED_MODEL_ID,
                authorId: 'user-ui-hieu',
                status: 'OPEN',
                version: 1,
                position: [0, 1, 0],
                normal: [0, 1, 0],
                cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
                comments: [],
                updatedAt: '2026-12-20T04:00:00.000Z',
              },
            ],
          },
        },
      });
      assert.equal(liveInvalidUuidImport.statusCode, 422);
      assert.equal((liveInvalidUuidImport.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
      assert.equal((liveInvalidUuidImport.body as any).itemErrors[0].reasonCode, 'INVALID_UUID');

      const liveUnknownAuthorImport = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${POSTGRES_SEED_MODEL_ID}/import`,
        headers: { authorization: leadBearer },
        body: {
          mode: 'STRICT',
          payload: {
            schemaVersion: '1.0',
            exportedAt: '2026-12-20T04:00:00.000Z',
            modelMeta: {
              name: 'turbine_housing_v1.glb',
              fileHash: POSTGRES_SEED_MODEL_FILE_HASH,
            },
            annotations: [
              {
                id: randomUUID(),
                modelId: POSTGRES_SEED_MODEL_ID,
                authorId: randomUUID(),
                status: 'OPEN',
                version: 1,
                position: [0, 1, 0],
                normal: [0, 1, 0],
                cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
                comments: [],
                updatedAt: '2026-12-20T04:00:00.000Z',
              },
            ],
          },
        },
      });
      assert.equal(liveUnknownAuthorImport.statusCode, 422);
      assert.equal((liveUnknownAuthorImport.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
      assert.equal((liveUnknownAuthorImport.body as any).itemErrors[0].reasonCode, 'UNKNOWN_AUTHOR_ID');
    });

    it('5. Live import never persists a RESOLVED annotation whose qualifying comment was skipped (comment ownership, PROJECT_LEAD edit, REVIEWER immutability, race)', async (t) => {
      const app = new SpriterApiApplication({
        annotationRepo: storage.annotationRepo,
        userRepo: storage.userRepo,
        modelRepo: storage.modelRepo,
      });
      const login = async (email: string, password: string) => {
        const res = await app.handleRequest({
          method: 'POST',
          path: '/api/v1/auth/login',
          body: { email, password },
        });
        assert.equal(res.statusCode, 200);
        return `Bearer ${(res.body as { accessToken: string }).accessToken}`;
      };
      const [seedLead, , seedHieu] = getDefaultPostgresSeedUsers();
      const leadBearer = await login(seedLead!.email, 'SpriterLead#2026');
      const hieuBearer = await login(seedHieu!.email, 'SpriterUI#2026');

      const modelId = randomUUID();
      testModelIds.push(modelId);
      await storage.modelRepo.save({
        id: modelId,
        name: 'comment_ownership.glb',
        storage_key: `models/${modelId}/mesh.glb`,
        file_size: 2048,
        file_hash: 'd'.repeat(64),
        status: 'READY',
        uploaded_by: POSTGRES_SEED_LEAD_ID,
        created_at: '2026-12-20T02:00:00.000Z',
      });

      const annotationIds: string[] = [];
      const newAnnotationId = () => {
        const id = randomUUID();
        annotationIds.push(id);
        return id;
      };
      // HTTP imports generate their own audit event IDs, so clean those rows up by annotation.
      t.after(() =>
        storage.executor.query(
          `DELETE FROM operational_audit_logs WHERE annotation_id = ANY($1::uuid[])`,
          [annotationIds],
        ),
      );

      const createdAt = '2026-12-20T04:00:00.000Z';
      const seedPin = async (authorId: string, commentAuthorId: string, content: string) => {
        const id = newAnnotationId();
        const commentId = randomUUID();
        await storage.annotationRepo.insert(
          {
            id,
            model_id: modelId,
            author_id: authorId,
            status: 'IN_PROGRESS',
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            comments: [{ id: commentId, authorId: commentAuthorId, content, createdAt }],
            updated_at: createdAt,
          },
          {
            eventId: `pg-live-${randomUUID()}`,
            annotationId: id,
            actorId: authorId,
            outcome: 'CREATED',
            expectedVersion: 0,
            actualVersion: 1,
            createdAt,
            expiresAt: '2026-12-27T04:00:00.000Z',
          },
        );
        return { id, commentId };
      };
      const importPins = (
        bearer: string,
        pins: Array<{
          id: string;
          status: 'OPEN' | 'RESOLVED';
          comments: Array<{ id: string; content: string }>;
        }>,
      ) =>
        app.handleRequest({
          method: 'POST',
          path: `/api/v1/models/${modelId}/import`,
          headers: { authorization: bearer },
          body: {
            mode: 'STRICT',
            payload: {
              schemaVersion: '1.0',
              exportedAt: createdAt,
              modelMeta: { name: 'comment_ownership.glb', fileHash: 'd'.repeat(64) },
              annotations: pins.map((pin) => ({
                id: pin.id,
                modelId,
                authorId: POSTGRES_SEED_LEAD_ID,
                status: pin.status,
                version: 1,
                position: [0, 1, 0],
                normal: [0, 1, 0],
                cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
                comments: pin.comments.map((c) => ({
                  ...c,
                  authorId: POSTGRES_SEED_LEAD_ID,
                  createdAt,
                })),
                updatedAt: createdAt,
              })),
            },
          },
        });
      const errorsOf = (res: { statusCode: number; body: unknown }) => {
        const body = res.body as any;
        assert.deepEqual([res.statusCode, body.errorCode], [422, 'IMPORT_VALIDATION_FAILED']);
        return body.itemErrors.map((e: any) => [e.index, e.annotationId, e.reasonCode]);
      };
      const long = 'Comment long enough to resolve.';

      // 5a. Case A: a RESOLVED pin reusing another annotation's comment ID -> 422 and the whole batch rolls back
      const owner = await seedPin(POSTGRES_SEED_LEAD_ID, POSTGRES_SEED_LEAD_ID, 'Original owner comment.');
      for (const bearer of [hieuBearer, leadBearer]) {
        const siblingId = newAnnotationId();
        const thiefId = newAnnotationId();
        const res = await importPins(bearer, [
          { id: siblingId, status: 'OPEN', comments: [] },
          { id: thiefId, status: 'RESOLVED', comments: [{ id: owner.commentId, content: long }] },
        ]);
        assert.deepEqual(errorsOf(res), [[1, thiefId, 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION']]);
        assert.deepEqual(await storage.annotationRepo.findByIds([siblingId, thiefId]), []);
      }
      const ownerAfter = await storage.annotationRepo.findById(owner.id);
      assert.deepEqual(
        ownerAfter?.comments.map((c) => [c.id, c.content]),
        [[owner.commentId, 'Original owner comment.']],
      );

      // 5b. Case B: a PROJECT_LEAD lengthening a stored short comment -> the DB really holds the new text
      const shortPin = await seedPin(POSTGRES_SEED_LEAD_ID, POSTGRES_SEED_LEAD_ID, 'short');
      const leadRes = await importPins(leadBearer, [
        { id: shortPin.id, status: 'RESOLVED', comments: [{ id: shortPin.commentId, content: long }] },
      ]);
      assert.equal(leadRes.statusCode, 201);
      const resolved = await storage.annotationRepo.findById(shortPin.id);
      assert.equal(resolved?.status, 'RESOLVED');
      assert.deepEqual(
        resolved?.comments.map((c) => [c.id, c.content]),
        [[shortPin.commentId, long]],
      );

      // 5c. A REVIEWER cannot reach that upsert, even by changing the letter case of the stored UUID
      const reviewerPin = await seedPin(POSTGRES_SEED_HIEU_ID, POSTGRES_SEED_LEAD_ID, 'short');
      const spoofRes = await importPins(hieuBearer, [
        {
          id: reviewerPin.id,
          status: 'RESOLVED',
          comments: [{ id: reviewerPin.commentId.toUpperCase(), content: long }],
        },
      ]);
      assert.deepEqual(errorsOf(spoofRes), [[0, reviewerPin.id, 'MISSING_RESOLUTION_COMMENT']]);
      const untouched = await storage.annotationRepo.findById(reviewerPin.id);
      assert.equal(untouched?.status, 'IN_PROGRESS');
      assert.deepEqual(
        untouched?.comments.map((c) => [c.authorId, c.content]),
        [[POSTGRES_SEED_LEAD_ID, 'short']],
      );

      // 5c-2. Comment sync: a REVIEWER drops their own omitted comment, never another user's; a PROJECT_LEAD
      // replaces the thread. The response must equal what a later GET returns (joined names, order, ids).
      const syncPin = await seedPin(POSTGRES_SEED_HIEU_ID, POSTGRES_SEED_HIEU_ID, 'Own comment to drop.');
      const leadCommentId = randomUUID();
      await storage.executor.query(
        `INSERT INTO comments (id, annotation_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)`,
        [leadCommentId, syncPin.id, POSTGRES_SEED_LEAD_ID, 'Lead comment to keep.', createdAt],
      );
      const listSyncPin = async () => {
        const res = await app.handleRequest({
          method: 'GET',
          path: `/api/v1/models/${modelId}/annotations`,
          headers: { authorization: leadBearer },
          query: { limit: '200' },
        });
        return (res.body as any).items.find((a: any) => a.id === syncPin.id);
      };
      const newCommentId = randomUUID();
      const syncRes = await importPins(hieuBearer, [
        // Upper-case ids: PostgreSQL stores them lowercased and the response must say so.
        { id: syncPin.id.toUpperCase(), status: 'OPEN', comments: [{ id: newCommentId.toUpperCase(), content: long }] },
      ]);
      assert.equal(syncRes.statusCode, 201);
      const afterReviewer = await listSyncPin();
      assert.deepEqual(
        new Set(afterReviewer.comments.map((c: any) => c.id)),
        new Set([leadCommentId, newCommentId]),
      );
      assert.deepEqual((syncRes.body as any).annotations[0], afterReviewer);
      assert.deepEqual((app.publishedEvents.at(-1) as any).annotation, afterReviewer);

      const replaceRes = await importPins(leadBearer, [{ id: syncPin.id, status: 'OPEN', comments: [] }]);
      assert.equal(replaceRes.statusCode, 201);
      assert.deepEqual((await listSyncPin()).comments, []);
      assert.equal(
        (await storage.annotationRepo.findById(owner.id))?.comments.length,
        1,
        'other annotations keep their comments',
      );

      // 5d. Race: another transaction commits the same comment ID after the ownership pre-check passed
      const racedCommentId = randomUUID();
      const racedPinId = newAnnotationId();
      let racedImport: ReturnType<typeof importPins> | undefined;
      await storage.executor.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO comments (id, annotation_id, author_id, content, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [racedCommentId, owner.id, POSTGRES_SEED_LEAD_ID, 'Concurrent comment.', createdAt],
        );
        racedImport = importPins(leadBearer, [
          { id: racedPinId, status: 'RESOLVED', comments: [{ id: racedCommentId, content: long }] },
        ]);
        // Commit only once the import is blocked on our uncommitted comment row. Poll outside `tx`:
        // pg_stat_activity is snapshotted for the duration of a transaction.
        for (let attempt = 0; ; attempt++) {
          const waiting = await storage.executor.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INTO comments%'`,
          );
          if (waiting.rows.length > 0) break;
          assert.ok(attempt < 200, 'import never blocked on the concurrent comment insert');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      });
      assert.deepEqual(errorsOf(await racedImport!), [
        [0, racedPinId, 'COMMENT_ID_OWNED_BY_OTHER_ANNOTATION'],
      ]);
      assert.equal(await storage.annotationRepo.findById(racedPinId), undefined);
    });

    it('6. Live CLONE_AS_NEW import carries pins onto another model with fresh UUIDs and never touches the source rows', async (t) => {
      const app = new SpriterApiApplication({
        annotationRepo: storage.annotationRepo,
        userRepo: storage.userRepo,
        modelRepo: storage.modelRepo,
      });
      const login = async (email: string, password: string) => {
        const res = await app.handleRequest({
          method: 'POST',
          path: '/api/v1/auth/login',
          body: { email, password },
        });
        assert.equal(res.statusCode, 200);
        return `Bearer ${(res.body as { accessToken: string }).accessToken}`;
      };
      const [seedLead, , seedHieu] = getDefaultPostgresSeedUsers();
      const leadBearer = await login(seedLead!.email, 'SpriterLead#2026');
      const hieuBearer = await login(seedHieu!.email, 'SpriterUI#2026');

      const [modelA, modelB] = [randomUUID(), randomUUID()];
      testModelIds.push(modelA, modelB);
      for (const [id, hashChar] of [[modelA, 'e'], [modelB, 'f']] as const) {
        await storage.modelRepo.save({
          id,
          name: `revision_${hashChar}.glb`,
          storage_key: `models/${id}/mesh.glb`,
          file_size: 2048,
          file_hash: hashChar.repeat(64),
          status: 'READY',
          uploaded_by: POSTGRES_SEED_LEAD_ID,
          created_at: '2026-12-20T02:00:00.000Z',
        });
      }
      // Imports generate annotation ids and audit events; remove the audits before the models go away.
      const auditedIds: string[] = [];
      t.after(() =>
        storage.executor.query(
          `DELETE FROM operational_audit_logs WHERE annotation_id = ANY($1::uuid[])`,
          [auditedIds],
        ),
      );

      const createdAt = '2026-12-20T04:00:00.000Z';
      const sourceSeeds = [
        { status: 'RESOLVED', authorId: POSTGRES_SEED_HIEU_ID },
        { status: 'ARCHIVED', authorId: POSTGRES_SEED_LEAD_ID },
      ] as const;
      for (const { status, authorId } of sourceSeeds) {
        const id = randomUUID();
        auditedIds.push(id);
        await storage.annotationRepo.insert(
          {
            id,
            model_id: modelA,
            author_id: authorId,
            status,
            version: 5,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            camera_state: { position: [2, 2, 2], target: [0, 1, 0] },
            mesh_name: 'Blade_01',
            comments: [
              { id: randomUUID(), authorId: POSTGRES_SEED_LEAD_ID, content: 'Long enough to resolve.', createdAt },
              { id: randomUUID(), authorId: POSTGRES_SEED_HIEU_ID, content: 'ok', createdAt: '2026-12-20T04:01:00.000Z' },
            ],
            created_at: createdAt,
            updated_at: createdAt,
          },
          {
            eventId: `pg-live-${randomUUID()}`,
            annotationId: id,
            actorId: authorId,
            outcome: 'CREATED',
            expectedVersion: 0,
            actualVersion: 5,
            createdAt,
            expiresAt: '2026-12-27T04:00:00.000Z',
          },
        );
      }

      const rowsOf = async (modelId: string) => ({
        annotations: (
          await storage.executor.query(`SELECT * FROM annotations WHERE model_id = $1 ORDER BY id`, [modelId])
        ).rows,
        comments: (
          await storage.executor.query(
            `SELECT c.* FROM comments c JOIN annotations a ON a.id = c.annotation_id
             WHERE a.model_id = $1 ORDER BY c.id`,
            [modelId],
          )
        ).rows,
      });
      const importInto = async (bearer: string, mode: string, payload: ExportFileV1) => {
        const res = await app.handleRequest({
          method: 'POST',
          path: `/api/v1/models/${modelB}/import`,
          headers: { authorization: bearer },
          body: { mode, payload },
        });
        const body = res.body as any;
        if (res.statusCode === 201) auditedIds.push(...body.annotations.map((a: any) => a.id));
        return { statusCode: res.statusCode, body };
      };

      const exported = await app.handleRequest({
        method: 'GET',
        path: `/api/v1/models/${modelA}/export`,
        headers: { authorization: leadBearer },
      });
      const payload = exported.body as ExportFileV1;
      assert.equal(payload.annotations.length, 2);
      const sourceBefore = await rowsOf(modelA);
      assert.equal(sourceBefore.comments.length, 4);

      const forced = await importInto(leadBearer, 'FORCE_HASH_MISMATCH', payload);
      assert.equal(forced.statusCode, 422);
      assert.equal(forced.body.itemErrors[0].reasonCode, 'ANNOTATION_ID_OWNED_BY_OTHER_MODEL');

      // An unknown author on the second pin rolls everything back and is reported under the file's id.
      const unknownAuthor = structuredClone(payload);
      unknownAuthor.annotations[1]!.authorId = randomUUID();
      const rejected = await importInto(leadBearer, 'CLONE_AS_NEW', unknownAuthor);
      assert.equal(rejected.statusCode, 422);
      assert.deepEqual(
        rejected.body.itemErrors.map((e: any) => [e.index, e.annotationId, e.reasonCode]),
        [[1, payload.annotations[1]!.id, 'UNKNOWN_AUTHOR_ID']],
      );
      assert.deepEqual(await rowsOf(modelB), { annotations: [], comments: [] });
      assert.equal(app.publishedEvents.length, 0);

      // PROJECT_LEAD keeps the original authors.
      const leadClone = await importInto(leadBearer, 'CLONE_AS_NEW', payload);
      assert.equal(leadClone.statusCode, 201);
      assert.equal(leadClone.body.importedCount, 2);
      const sourceIds = new Set(payload.annotations.flatMap((a) => [a.id, ...a.comments.map((c) => c.id)]));
      for (const [i, copy] of leadClone.body.annotations.entries()) {
        const original = payload.annotations[i]!;
        assert.deepEqual([copy.modelId, copy.version], [modelB, 1]);
        for (const id of [copy.id, ...copy.comments.map((c: any) => c.id)]) {
          assert.ok(isValidUuid(id) && !sourceIds.has(id));
        }
        for (const key of ['status', 'position', 'normal', 'cameraState', 'meshName', 'authorId', 'authorName'] as const) {
          assert.deepEqual(copy[key], original[key], key);
        }
        assert.deepEqual(
          copy.comments.map((c: any) => [c.annotationId, c.authorId, c.content, c.createdAt]),
          original.comments.map((c) => [copy.id, c.authorId, c.content, c.createdAt]),
        );
      }
      assert.deepEqual(
        app.publishedEvents.map((e: any) => [e.type, e.modelId, e.annotation]),
        leadClone.body.annotations.map((a: any) => ['annotation:created', modelB, a]),
      );

      // REVIEWER becomes the author of every copy, including copies of other users' pins.
      const reviewerClone = await importInto(hieuBearer, 'CLONE_AS_NEW', payload);
      assert.equal(reviewerClone.statusCode, 201);
      assert.deepEqual(
        new Set(reviewerClone.body.annotations.flatMap((a: any) => [a, ...a.comments]).map((x: any) => x.authorId)),
        new Set([POSTGRES_SEED_HIEU_ID]),
      );

      const targetRows = await rowsOf(modelB);
      assert.deepEqual([targetRows.annotations.length, targetRows.comments.length], [4, 8]);
      assert.ok(targetRows.annotations.every((a: any) => a.version === 1));
      const audits = await storage.executor.query(
        `SELECT outcome, expected_version, actual_version FROM operational_audit_logs
         WHERE annotation_id = ANY($1::uuid[])`,
        [targetRows.annotations.map((a: any) => a.id)],
      );
      assert.equal(audits.rows.length, 4);
      for (const row of audits.rows) {
        assert.deepEqual({ ...row }, { outcome: 'CREATED', expected_version: 0, actual_version: 1 });
      }
      assert.deepEqual(await rowsOf(modelA), sourceBefore, 'source model rows stay untouched');
    });

    it('7. Live model revisions: 0002 schema, many-to-many links, ON DELETE behavior, and POST/GET /models/:id/revisions over HTTP', async () => {
      const tables = await storage.executor.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name LIKE 'model_revision%' ORDER BY table_name`,
      );
      assert.deepEqual(
        tables.rows.map((r) => r.table_name),
        ['model_revision_annotations', 'model_revisions'],
      );

      const createdAt = '2026-12-20T05:00:00.000Z';
      const [modelA, modelB] = [randomUUID(), randomUUID()];
      testModelIds.push(modelA, modelB);
      for (const id of [modelA, modelB]) {
        await storage.modelRepo.save({
          id,
          name: 'revisions.glb',
          storage_key: `models/${id}/revisions.glb`,
          file_size: 2048,
          file_hash: 'd'.repeat(64),
          status: 'READY',
          uploaded_by: POSTGRES_SEED_LEAD_ID,
          created_at: createdAt,
        });
      }
      const auditOf = (annotationId: string, outcome: 'CREATED' | 'DELETED') => {
        const eventId = `pg-live-${randomUUID()}`;
        testEventIds.push(eventId);
        return {
          eventId,
          annotationId,
          actorId: POSTGRES_SEED_LEAD_ID,
          outcome,
          expectedVersion: outcome === 'CREATED' ? 0 : 1,
          actualVersion: 1,
          createdAt,
          expiresAt: '2026-12-27T05:00:00.000Z',
        };
      };
      const insertPin = async (modelId: string, status: InternalDbAnnotationRecord['status'] = 'OPEN') => {
        const id = randomUUID();
        await storage.annotationRepo.insert(
          {
            id,
            model_id: modelId,
            author_id: POSTGRES_SEED_LEAD_ID,
            status,
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            camera_state: { position: [2, 2, 2], target: [0, 1, 0] },
            comments: [],
            created_at: createdAt,
            updated_at: createdAt,
          },
          auditOf(id, 'CREATED'),
        );
        return id;
      };
      const [srcPin1, srcPin2] = [await insertPin(modelA), await insertPin(modelA)];
      const [pin1, pin2] = [await insertPin(modelB), await insertPin(modelB)];
      const archivedPin = await insertPin(modelB, 'ARCHIVED');

      // A separate pool: closing this server must not close the suite's storage.
      const started = await startSpriterServerWithStorage(0, {
        databaseUrl: process.env.DATABASE_URL!,
        seedDefaults: false,
      });
      try {
        if (!started.server.listening) {
          await new Promise((resolve) => started.server.once('listening', resolve));
        }
        const baseUrl = `http://127.0.0.1:${(started.server.address() as AddressInfo).port}/api/v1`;
        const request = async (method: string, urlPath: string, body?: unknown, token?: string) => {
          const res = await fetch(`${baseUrl}${urlPath}`, {
            method,
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          });
          return { status: res.status, body: (await res.json()) as any };
        };
        const lead = getDefaultPostgresSeedUsers()[0]!;
        const login = await request('POST', '/auth/login', { email: lead.email, password: 'SpriterLead#2026' });
        const token = login.body.accessToken as string;
        const revisionsPath = `/models/${modelB}/revisions`;
        const create = (body: unknown) => request('POST', revisionsPath, body, token);
        const list = async () => {
          const res = await request('GET', revisionsPath, undefined, token);
          assert.equal(res.status, 200);
          return res.body.items as any[];
        };

        assert.equal((await request('GET', revisionsPath)).status, 401);
        assert.equal((await request('GET', '/models/not-a-uuid/revisions', undefined, token)).status, 404);

        const globalRev = await create({ scope: 'GLOBAL', sourceModelId: modelA, summary: 'Global change' });
        assert.equal(globalRev.status, 201);
        assert.equal(globalRev.body.revisionNumber, 2);
        assert.equal(globalRev.body.authorName, lead.name);
        assert.deepEqual(globalRev.body.addressedAnnotationIds, []);

        // Upper-case spellings of the same UUID are deduplicated instead of violating the primary key.
        const multi = await create({
          scope: 'ANNOTATIONS',
          sourceModelId: modelA,
          summary: 'Fix two pins',
          addressedAnnotationIds: [pin1, pin2, pin1.toUpperCase()],
          sourceAnnotationIds: [srcPin1, srcPin2, srcPin1],
        });
        assert.equal(multi.status, 201);
        assert.equal(multi.body.revisionNumber, 3);
        assert.deepEqual(multi.body.addressedAnnotationIds, [pin1, pin2]);
        assert.deepEqual(multi.body.sourceAnnotationIds, [srcPin1, srcPin2]);

        const single = await create({ scope: 'ANNOTATIONS', summary: 'Fix one pin', addressedAnnotationIds: [pin1] });
        assert.equal(single.body.revisionNumber, 4);

        for (const [addressedAnnotationIds, errorCode] of [
          [[srcPin1], 'VALIDATION_FAILED'],
          [[randomUUID()], 'VALIDATION_FAILED'],
          [['not-a-uuid'], 'VALIDATION_FAILED'],
          [[pin1, archivedPin], 'ANNOTATION_ARCHIVED_IMMUTABLE'],
        ] as const) {
          const res = await create({ scope: 'ANNOTATIONS', summary: 'Rejected', addressedAnnotationIds });
          assert.deepEqual([res.status, res.body.errorCode], [422, errorCode]);
        }

        // PostgreSQL has no link order column: compare the multi-pin revision as address -> source pairs.
        const listed = await list();
        assert.deepEqual(listed.map((r) => r.id), [single.body.id, multi.body.id, globalRev.body.id]);
        assert.deepEqual([listed[0], listed[2]], [single.body, globalRev.body]);
        const pairs = (r: any) =>
          Object.fromEntries(r.addressedAnnotationIds.map((id: string, i: number) => [id, r.sourceAnnotationIds[i]]));
        assert.deepEqual(pairs(listed[1]), { [pin1]: srcPin1, [pin2]: srcPin2 });

        // Many-to-many: pin1 is addressed by two revisions.
        const pin1Links = await storage.executor.query(
          `SELECT revision_id FROM model_revision_annotations WHERE annotation_id = $1::uuid`,
          [pin1],
        );
        assert.equal(pin1Links.rows.length, 2);

        // Deleting a pin cascades to its links only; the revisions themselves stay.
        assert.equal(await storage.annotationRepo.deleteById(pin1, auditOf(pin1, 'DELETED')), true);
        const afterDelete = await list();
        assert.deepEqual(afterDelete.map((r) => r.addressedAnnotationIds), [[], [pin2], []]);
        assert.deepEqual(afterDelete[1].sourceAnnotationIds, [srcPin2]);

        // Deleting the original pin or the source model only clears the reference (ON DELETE SET NULL).
        await storage.annotationRepo.deleteById(srcPin2, auditOf(srcPin2, 'DELETED'));
        await storage.executor.query(`DELETE FROM models WHERE id = $1::uuid`, [modelA]);
        const afterSourceDelete = await list();
        assert.equal(afterSourceDelete.length, 3);
        assert.deepEqual(afterSourceDelete[1].addressedAnnotationIds, [pin2]);
        assert.ok(afterSourceDelete.every((r) => !('sourceAnnotationIds' in r) && !('sourceModelId' in r)));
      } finally {
        await started.close();
      }

      // A link to an annotation deleted mid-request rolls the whole revision back.
      const orphan: InternalDbModelRevisionRecord = {
        id: randomUUID(),
        model_id: modelB,
        revision_number: 9,
        scope: 'ANNOTATIONS',
        summary: 'Raced',
        author_id: POSTGRES_SEED_LEAD_ID,
        addressed_annotation_ids: [pin2, pin1],
        created_at: createdAt,
      };
      await assert.rejects(() => storage.modelRevisionRepo.save(orphan), RevisionAnnotationMissingError);
      assert.equal(await storage.modelRevisionRepo.getMaxRevisionNumber([modelB]), 4);

      // Deleting the model removes its revisions.
      await storage.executor.query(`DELETE FROM models WHERE id = $1::uuid`, [modelB]);
      assert.deepEqual(await storage.modelRevisionRepo.listByModel(modelB), []);
    });
  },
);
