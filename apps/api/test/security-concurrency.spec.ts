import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { io as createSocketClient, type Socket } from 'socket.io-client';
import type { ExportFileV1, RoomJoinAck, ServerRealtimeEvent } from '@spriter/shared';
import { SpriterApiApplication } from '../src/http/app-router.ts';
import { InMemoryAnnotationRepository } from '../src/modules/annotations/adapters/in-memory.repository.ts';
import { MAX_KNOWN_VERSIONS_KEYS } from '../src/modules/annotations/adapters/socket-realtime.gateway.ts';
import { AnnotationService } from '../src/modules/annotations/domain/annotation.service.ts';
import {
  type AnnotationRepositoryPort,
  ImportPersistenceValidationError,
  ImportVersionGuardError,
} from '../src/modules/annotations/domain/ports.ts';
import { AnnotationController } from '../src/modules/annotations/http/annotation.controller.ts';
import { InMemoryUserRepository } from '../src/modules/auth/adapters/in-memory-user.repository.ts';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AuthService,
  MAX_PASSWORD_LENGTH,
} from '../src/modules/auth/domain/auth.service.ts';
import type { InternalDbUserRecord, UserRepositoryPort } from '../src/modules/auth/domain/ports.ts';
import {
  InMemoryModelRepository,
  S3CompatiblePresignerAdapter,
} from '../src/modules/models/adapters/s3-presigned-storage.adapter.ts';
import { MAX_MODEL_FILE_BYTES, ModelService } from '../src/modules/models/domain/model.service.ts';
import { startSpriterHttpServer } from '../src/server.ts';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function waitForEvent<T>(socket: Socket, event: string, timeoutMs = 4000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('@spriter/api — Security, Concurrency & Hardening Suite (P0-4, P0-5, P0-6, P1-2, P1-6, P2-2, UI-11)', () => {
  it('1. [P0-4] addComment retries on transient CAS conflict, rejects ARCHIVED/deleted mid-retry, and returns 409 without ghost comment:created when exhausted', async () => {
    const baseRepo = new InMemoryAnnotationRepository();
    const publishedEvents: ServerRealtimeEvent[] = [];

    baseRepo.seedRecord({
      id: 'ann-cas-1',
      model_id: 'model-gltf-01',
      author_id: 'user-ui-hieu',
      author_name: 'Hồ Trọng Hiếu (Collab UI)',
      status: 'OPEN',
      version: 1,
      position: [1, 2, 3],
      normal: [0, 1, 0],
      camera_state: { position: [2, 3, 4], target: [1, 2, 3] },
      comments: [
        {
          id: 'cmt-init',
          authorId: 'user-ui-hieu',
          content: 'Initial pin note with sufficient length.',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      updated_at: '2026-12-20T00:00:00.000Z',
    });

    let failNextCasCalls = 1;
    let mutateOnFail: 'BUMP_VERSION' | 'ARCHIVE' | 'DELETE' | 'KEEP_FAILING' = 'BUMP_VERSION';

    const interceptedRepo: AnnotationRepositoryPort = {
      findModelById: (m) => baseRepo.findModelById(m),
      findById: (id) => baseRepo.findById(id),
      listByModel: (m, opts) => baseRepo.listByModel(m, opts),
      listVersionIndex: (m) => baseRepo.listVersionIndex(m),
      insert: (r, a) => baseRepo.insert(r, a),
      deleteById: (id, a) => baseRepo.deleteById(id, a),
      bulkReplaceOrInsert: (m, recs, audits) => baseRepo.bulkReplaceOrInsert(m, recs, audits),
      appendAuditLog: (a) => baseRepo.appendAuditLog(a),
      getAuditLogs: () => baseRepo.getAuditLogs(),
      purgeExpiredAuditLogs: (now) => baseRepo.purgeExpiredAuditLogs(now),
      async updateIfVersion(id, expectedVersion, updatedRow, audit) {
        if (failNextCasCalls > 0) {
          failNextCasCalls--;
          const latest = await baseRepo.findById(id);
          if (latest) {
            if (mutateOnFail === 'BUMP_VERSION') {
              baseRepo.seedRecord({ ...latest, version: latest.version + 1 });
            } else if (mutateOnFail === 'ARCHIVE') {
              baseRepo.seedRecord({ ...latest, status: 'ARCHIVED', version: latest.version + 1 });
            } else if (mutateOnFail === 'DELETE') {
              await baseRepo.deleteById(id, audit);
            }
          }
          return false;
        }
        return baseRepo.updateIfVersion(id, expectedVersion, updatedRow, audit);
      },
    };

    const service = new AnnotationService(interceptedRepo, undefined, {
      publishToModelRoom: (_modelId, evt) => publishedEvents.push(evt),
    });
    const controller = new AnnotationController(service);

    // Case A: Attempt 1 sees concurrent bump (v1 -> v2), Attempt 2 succeeds cleanly (v2 -> v3)
    const retrySuccess = await controller.addComment({
      params: { id: 'ann-cas-1' },
      actorId: 'user-3d-huy',
      actorName: 'Hoàng Đức Huy (3D Viewport)',
      body: { content: 'Recovered after transient CAS retry.' },
    });
    assert.equal(retrySuccess.statusCode, 201);
    assert.equal((retrySuccess.body as any).version, 3);
    assert.equal((retrySuccess.body as any).comments.length, 2);
    assert.equal(publishedEvents.length, 1);
    assert.equal(publishedEvents[0]?.type, 'comment:created');
    if (publishedEvents[0]?.type === 'comment:created') {
      assert.equal(publishedEvents[0].previousVersion, 2);
      assert.equal(publishedEvents[0].annotationVersion, 3);
      assert.match(publishedEvents[0].comment.id, UUID_V4_REGEX);
    }

    // Case B: Persistent contention across all 3 attempts -> 409 CONCURRENCY_CONFLICT and ZERO ghost events
    publishedEvents.length = 0;
    failNextCasCalls = 10;
    mutateOnFail = 'KEEP_FAILING';
    const exhaustedRes = await controller.addComment({
      params: { id: 'ann-cas-1' },
      actorId: 'user-3d-huy',
      body: { content: 'Should fail with 409 after 3 CAS failures.' },
    });
    assert.equal(exhaustedRes.statusCode, 409);
    assert.equal((exhaustedRes.body as any).errorCode, 'CONCURRENCY_CONFLICT');
    assert.equal((exhaustedRes.body as any).currentVersion, 3);
    assert.equal((exhaustedRes.body as any).serverSnapshot.version, 3);
    assert.equal(publishedEvents.length, 0, 'MUST NOT emit comment:created when CAS fails');

    // Case C: Archived between attempt 1 and attempt 2 -> 422 ANNOTATION_ARCHIVED_IMMUTABLE, ZERO events
    publishedEvents.length = 0;
    failNextCasCalls = 1;
    mutateOnFail = 'ARCHIVE';
    const archivedMidRetry = await controller.addComment({
      params: { id: 'ann-cas-1' },
      actorId: 'user-3d-huy',
      body: { content: 'Should fail because pin was archived during retry.' },
    });
    assert.equal(archivedMidRetry.statusCode, 422);
    assert.equal((archivedMidRetry.body as any).errorCode, 'ANNOTATION_ARCHIVED_IMMUTABLE');
    assert.equal(publishedEvents.length, 0);

    // Case D: Deleted between attempt 1 and attempt 2 -> 404 ANNOTATION_NOT_FOUND, ZERO events
    baseRepo.seedRecord({
      id: 'ann-cas-del',
      model_id: 'model-gltf-01',
      author_id: 'user-ui-hieu',
      status: 'OPEN',
      version: 1,
      position: [0, 0, 0],
      normal: [0, 1, 0],
      comments: [],
      updated_at: '2026-12-20T00:00:00.000Z',
    });
    publishedEvents.length = 0;
    failNextCasCalls = 1;
    mutateOnFail = 'DELETE';
    const deletedMidRetry = await controller.addComment({
      params: { id: 'ann-cas-del' },
      actorId: 'user-3d-huy',
      body: { content: 'Should fail with 404 because pin was deleted during retry.' },
    });
    assert.equal(deletedMidRetry.statusCode, 404);
    assert.equal((deletedMidRetry.body as any).errorCode, 'ANNOTATION_NOT_FOUND');
    assert.equal(publishedEvents.length, 0);
  });

  it('2. [UI-11 & P0-4] Populates authorName on newly created annotations & comments and generates UUID v4 IDs for new entities', async () => {
    const app = new SpriterApiApplication();

    // Register a new user -> UUID id
    const regRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/register',
      body: {
        email: 'uuid.tester@spriter.local',
        name: 'UUID Engineer',
        password: 'Strong#Password2026',
      },
    });
    assert.equal(regRes.statusCode, 201);
    const regUser = (regRes.body as any).user;
    assert.match(regUser.id, UUID_V4_REGEX);
    const regBearer = `Bearer ${(regRes.body as any).accessToken}`;

    // Request presigned model upload -> UUID modelId
    const uploadRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/upload-url',
      headers: { authorization: regBearer },
      body: {
        fileName: 'uuid_test_part.glb',
        fileSize: 2048,
        fileHash: 'b'.repeat(64),
      },
    });
    assert.equal(uploadRes.statusCode, 201);
    assert.match((uploadRes.body as any).modelId, UUID_V4_REGEX);

    // Create annotation -> UUID annotation.id, UUID comment.id, populated authorName
    const createRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/annotations',
      headers: { authorization: regBearer },
      body: {
        position: [1, 2, 3],
        normal: [0, 1, 0],
        cameraState: { position: [4, 5, 6], target: [1, 2, 3] },
        initialComment: 'Inspect bolt fillet curvature near flange.',
      },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.body as any;
    assert.match(created.id, UUID_V4_REGEX);
    assert.equal(created.authorName, 'UUID Engineer');
    assert.match(created.comments[0].id, UUID_V4_REGEX);
    assert.equal(created.comments[0].authorName, 'UUID Engineer');

    // Add comment as Tech Lead -> UUID comment.id, populated authorName on snapshot & realtime event
    const leadLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const leadBearer = `Bearer ${(leadLogin.body as any).accessToken}`;

    const commentRes = await app.handleRequest({
      method: 'POST',
      path: `/api/v1/annotations/${created.id}/comments`,
      headers: { authorization: leadBearer },
      body: { content: 'Confirmed CAD update scheduled for revision 2.' },
    });
    assert.equal(commentRes.statusCode, 201);
    const commented = commentRes.body as any;
    assert.equal(commented.comments[1].authorName, 'Nekover2 (Tech Lead)');
    assert.match(commented.comments[1].id, UUID_V4_REGEX);

    const lastEvt = app.publishedEvents[app.publishedEvents.length - 1];
    assert.equal(lastEvt?.type, 'comment:created');
    if (lastEvt?.type === 'comment:created') {
      assert.equal(lastEvt.comment.authorName, 'Nekover2 (Tech Lead)');
    }
  });

  it('3. [P0-5a] Protects /metrics, /api/v1/metrics, and POST /api/v1/internal/audit-logs/purge with PROJECT_LEAD RBAC or configured x-internal-token', async () => {
    const app = new SpriterApiApplication({ internalAdminToken: 'secret-ops-token-2026' });

    const reviewerLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
    });
    const reviewerBearer = `Bearer ${(reviewerLogin.body as any).accessToken}`;

    const leadLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const leadBearer = `Bearer ${(leadLogin.body as any).accessToken}`;

    const endpoints: Array<{ method: 'GET' | 'POST'; path: string }> = [
      { method: 'GET', path: '/metrics' },
      { method: 'GET', path: '/api/v1/metrics' },
      { method: 'POST', path: '/api/v1/internal/audit-logs/purge' },
    ];

    for (const ep of endpoints) {
      // Unauthenticated -> 401
      const unauth = await app.handleRequest({ method: ep.method, path: ep.path });
      assert.equal(unauth.statusCode, 401, `${ep.method} ${ep.path} must require auth`);
      assert.equal((unauth.body as any).errorCode, 'UNAUTHORIZED');

      // Wrong internal token -> 401
      const wrongInternal = await app.handleRequest({
        method: ep.method,
        path: ep.path,
        headers: { internalToken: 'wrong-token' },
      });
      assert.equal(wrongInternal.statusCode, 401);

      // REVIEWER -> 403 FORBIDDEN_OPERATION
      const reviewerRes = await app.handleRequest({
        method: ep.method,
        path: ep.path,
        headers: { authorization: reviewerBearer },
      });
      assert.equal(reviewerRes.statusCode, 403, `${ep.method} ${ep.path} must reject REVIEWER`);
      assert.equal((reviewerRes.body as any).errorCode, 'FORBIDDEN_OPERATION');

      // PROJECT_LEAD -> 200 OK
      const leadRes = await app.handleRequest({
        method: ep.method,
        path: ep.path,
        headers: { authorization: leadBearer },
      });
      assert.equal(leadRes.statusCode, 200);

      // Valid x-internal-token -> 200 OK
      const internalRes = await app.handleRequest({
        method: ep.method,
        path: ep.path,
        headers: { internalToken: 'secret-ops-token-2026' },
      });
      assert.equal(internalRes.statusCode, 200);
    }

    // When INTERNAL_ADMIN_TOKEN is NOT configured, x-internal-token is never accepted
    const noTokenApp = new SpriterApiApplication();
    const rejected = await noTokenApp.handleRequest({
      method: 'GET',
      path: '/api/v1/metrics',
      headers: { internalToken: 'anything' },
    });
    assert.equal(rejected.statusCode, 401);
  });

  it('4. [P0-5b & P0-5c & P1-6] Rejects deleted-user JWTs, malformed JWT headers/claims, >128 char passwords, and missing JWT_SECRET in production', async () => {
    // 1. Deleted user JWT rejection
    const backingStore = new Map<string, InternalDbUserRecord>();
    const seedRepo = new InMemoryUserRepository();
    const hieu = (await seedRepo.findByEmail('hieu@spriter.local'))!;
    backingStore.set(hieu.id, hieu);

    const deletableRepo: UserRepositoryPort = {
      async findByEmail(email) {
        return Array.from(backingStore.values()).find((u) => u.email === email.toLowerCase());
      },
      async findById(id) {
        return backingStore.get(id);
      },
      async insert(user) {
        backingStore.set(user.id, user);
      },
    };

    const app = new SpriterApiApplication({ userRepo: deletableRepo });
    const loginRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
    });
    assert.equal(loginRes.statusCode, 200);
    const token = (loginRes.body as any).accessToken as string;
    assert.ok(await app.authService.getAuthenticatedUser(token));

    // Delete user from DB -> JWT MUST be rejected (never fall back to raw claims)
    backingStore.delete(hieu.id);
    assert.equal(await app.authService.getAuthenticatedUser(token), null);
    const meAfterDelete = await app.handleRequest({
      method: 'GET',
      path: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(meAfterDelete.statusCode, 401);

    // 2. Reject JWT with non-HS256 header alg or invalid role claim even if signed with the same secret
    const authWithSecret = new AuthService(seedRepo, 'test-secret-key');
    const makeTamperedToken = (headerObj: object, payloadObj: object) => {
      const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
      const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      const s = createHmac('sha256', 'test-secret-key').update(`${h}.${p}`).digest('base64url');
      return `${h}.${p}.${s}`;
    };
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    assert.equal(
      authWithSecret.verifyAccessToken(
        makeTamperedToken(
          { alg: 'none', typ: 'JWT' },
          { sub: hieu.id, email: hieu.email, name: hieu.name, role: 'REVIEWER', exp: futureExp },
        ),
      ),
      null,
    );
    assert.equal(
      authWithSecret.verifyAccessToken(
        makeTamperedToken(
          { alg: 'HS256', typ: 'JWT' },
          { sub: hieu.id, email: hieu.email, name: hieu.name, role: 'SUPERADMIN', exp: futureExp },
        ),
      ),
      null,
    );

    // 3. Password length cap (> 128 chars rejected on register & login)
    const tooLongPassword = 'A'.repeat(MAX_PASSWORD_LENGTH + 1);
    const longReg = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/register',
      body: { email: 'longpw@spriter.local', name: 'Long Pw', password: tooLongPassword },
    });
    assert.equal(longReg.statusCode, 422);

    const longLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'hieu@spriter.local', password: tooLongPassword },
    });
    assert.equal(longLogin.statusCode, 401);

    // Unknown email login still returns 401 cleanly (constant-work dummy scrypt)
    const unknownLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'nobody@spriter.local', password: 'WrongPassword#2026' },
    });
    assert.equal(unknownLogin.statusCode, 401);

    // 4. Fail-fast JWT_SECRET when NODE_ENV=production
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwtSecret = process.env.JWT_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_SECRET;
      assert.throws(() => new AuthService(seedRepo), /JWT_SECRET/);

      // Works when explicit secret or env JWT_SECRET is set
      assert.doesNotThrow(() => new AuthService(seedRepo, 'prod-explicit-secret'));
      process.env.JWT_SECRET = 'prod-env-secret';
      assert.doesNotThrow(() => new AuthService(seedRepo));
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwtSecret;
    }
  });

  it('5. [P0-5d] Enforces upload fileSize cap, confirmModelUpload ownership RBAC, and real S3 HEAD + GLB magic verification', async () => {
    // Spin up a local mock S3 server to test real SigV4 HEAD + Range GET verification
    const objects = new Map<string, Buffer>();
    const mockS3 = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      assert.ok(url.searchParams.get('X-Amz-Signature'), 'S3 request must be SigV4 signed');
      const data = objects.get(url.pathname);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const range = req.headers.range;
        if (range === 'bytes=0-3') {
          const slice = data.subarray(0, 4);
          res.writeHead(206, { 'Content-Length': String(slice.length) });
          res.end(slice);
          return;
        }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return;
      }
      res.writeHead(405);
      res.end();
    });

    await new Promise<void>((resolve) => mockS3.listen(0, '127.0.0.1', () => resolve()));
    const s3Port = (mockS3.address() as AddressInfo).port;

    try {
      const verifyingStorage = new S3CompatiblePresignerAdapter(
        `http://127.0.0.1:${s3Port}`,
        'models',
        'test_secret',
        'test_key',
        'us-east-1',
        () => new Date(),
        { verifyUploads: true },
      );

      const app = new SpriterApiApplication({ storage: verifyingStorage });
      const hieuLogin = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
      });
      const hieuBearer = `Bearer ${(hieuLogin.body as any).accessToken}`;

      const huyLogin = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: 'huy@spriter.local', password: 'Spriter3D#2026' },
      });
      const huyBearer = `Bearer ${(huyLogin.body as any).accessToken}`;

      const leadLogin = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
      });
      const leadBearer = `Bearer ${(leadLogin.body as any).accessToken}`;

      const validHash = 'c'.repeat(64);

      // 1. fileSize <= 0 or > MAX_MODEL_FILE_BYTES -> 400 VALIDATION_FAILED
      const zeroSize = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/models/upload-url',
        headers: { authorization: hieuBearer },
        body: { fileName: 'zero.glb', fileSize: 0, fileHash: validHash },
      });
      assert.equal(zeroSize.statusCode, 400);
      assert.equal((zeroSize.body as any).errorCode, 'VALIDATION_FAILED');

      const hugeSize = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/models/upload-url',
        headers: { authorization: hieuBearer },
        body: { fileName: 'huge.glb', fileSize: MAX_MODEL_FILE_BYTES + 1, fileHash: validHash },
      });
      assert.equal(hugeSize.statusCode, 400);
      assert.equal((hugeSize.body as any).errorCode, 'VALIDATION_FAILED');

      // 2. Reserve a 16-byte .glb upload as Hieu
      const reserveRes = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/models/upload-url',
        headers: { authorization: hieuBearer },
        body: { fileName: 'verified_valve.glb', fileSize: 16, fileHash: validHash },
      });
      assert.equal(reserveRes.statusCode, 201);
      const { modelId, storageKey } = reserveRes.body as { modelId: string; storageKey: string };
      const s3Path = `/models/${storageKey}`;

      // 3. Non-owner REVIEWER (Huy) attempting to confirm Hieu's upload -> 403 FORBIDDEN_OPERATION
      const forbiddenConfirm = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${modelId}/confirm`,
        headers: { authorization: huyBearer },
        body: { fileSize: 16, fileHash: validHash },
      });
      assert.equal(forbiddenConfirm.statusCode, 403);
      assert.equal((forbiddenConfirm.body as any).errorCode, 'FORBIDDEN_OPERATION');

      // 4. Missing object in S3 -> 422 MODEL_UPLOAD_NOT_READY
      const missingObjRes = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${modelId}/confirm`,
        headers: { authorization: hieuBearer },
        body: { fileSize: 16, fileHash: validHash },
      });
      assert.equal(missingObjRes.statusCode, 422);
      assert.equal((missingObjRes.body as any).errorCode, 'MODEL_UPLOAD_NOT_READY');

      // 5. Wrong file size in S3 (8 bytes vs reserved 16) -> 422 VALIDATION_FAILED
      objects.set(s3Path, Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]));
      const wrongSizeRes = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${modelId}/confirm`,
        headers: { authorization: hieuBearer },
        body: { fileSize: 16, fileHash: validHash },
      });
      assert.equal(wrongSizeRes.statusCode, 422);
      assert.equal((wrongSizeRes.body as any).errorCode, 'VALIDATION_FAILED');

      // 6. Wrong GLB magic bytes (16 bytes starting with 0xdeadbeef) -> 422 VALIDATION_FAILED
      objects.set(
        s3Path,
        Buffer.from([0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      );
      const badMagicRes = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${modelId}/confirm`,
        headers: { authorization: hieuBearer },
        body: { fileSize: 16, fileHash: validHash },
      });
      assert.equal(badMagicRes.statusCode, 422);
      assert.equal((badMagicRes.body as any).errorCode, 'VALIDATION_FAILED');

      // 7. Valid 16-byte GLB header ("glTF") -> owner or PROJECT_LEAD can confirm (200 READY)
      objects.set(
        s3Path,
        Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0]),
      );
      const okConfirmRes = await app.handleRequest({
        method: 'POST',
        path: `/api/v1/models/${modelId}/confirm`,
        headers: { authorization: leadBearer },
        body: { fileSize: 16, fileHash: validHash },
      });
      assert.equal(okConfirmRes.statusCode, 200);
      assert.equal((okConfirmRes.body as any).status, 'READY');
    } finally {
      await new Promise<void>((resolve) => mockS3.close(() => resolve()));
    }
  });

  it('6. [P0-5e & P0-6 & P2-2] Hardens /import (empty STRICT hash, null payload, ARCHIVED immutability, RBAC, authorId anti-forgery, 409 version guard, realtime broadcasts)', async () => {
    const app = new SpriterApiApplication();
    const hieuLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
    });
    const hieuBearer = `Bearer ${(hieuLogin.body as any).accessToken}`;
    const hieuUser = (hieuLogin.body as any).user;

    const leadLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const leadBearer = `Bearer ${(leadLogin.body as any).accessToken}`;
    const leadToken = (leadLogin.body as any).accessToken as string;

    const modelHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    // Seed an existing lead-authored OPEN pin and an existing ARCHIVED pin
    app.annotationRepo.seedRecord({
      id: 'ann-lead-open',
      model_id: 'model-gltf-01',
      author_id: 'user-lead-nekover2',
      author_name: 'Nekover2 (Tech Lead)',
      status: 'OPEN',
      version: 2,
      position: [0, 1, 0],
      normal: [0, 1, 0],
      camera_state: { position: [2, 2, 2], target: [0, 1, 0] },
      comments: [],
      updated_at: '2026-12-20T00:00:00.000Z',
    });
    app.annotationRepo.seedRecord({
      id: 'ann-archived-lock',
      model_id: 'model-gltf-01',
      author_id: 'user-lead-nekover2',
      status: 'ARCHIVED',
      version: 4,
      position: [1, 1, 1],
      normal: [0, 1, 0],
      camera_state: { position: [2, 2, 2], target: [1, 1, 1] },
      comments: [],
      updated_at: '2026-12-20T00:00:00.000Z',
    });

    const baseExport = (
      annotations: ExportFileV1['annotations'],
      fileHash: string = modelHash,
    ): ExportFileV1 => ({
      schemaVersion: '1.0',
      exportedAt: '2026-12-20T01:00:00.000Z',
      modelMeta: { name: 'turbine_housing_v1.glb', fileHash },
      annotations,
    });

    const makeAnn = (id: string, authorId: string) => ({
      id,
      modelId: 'model-gltf-01',
      authorId,
      status: 'OPEN' as const,
      version: 1,
      position: [0, 2, 0] as [number, number, number],
      normal: [0, 1, 0] as [number, number, number],
      cameraState: {
        position: [3, 3, 3] as [number, number, number],
        target: [0, 2, 0] as [number, number, number],
      },
      comments: [],
      updatedAt: '2026-12-20T01:00:00.000Z',
    });

    // 1. STRICT mode MUST reject empty fileHash "" (409 IMPORT_MODEL_HASH_MISMATCH)
    const emptyHashRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: leadBearer },
      body: { mode: 'STRICT', payload: baseExport([], '') },
    });
    assert.equal(emptyHashRes.statusCode, 409);
    assert.equal((emptyHashRes.body as any).errorCode, 'IMPORT_MODEL_HASH_MISMATCH');

    // 2. null payload -> clean 422 IMPORT_VALIDATION_FAILED (never throws TypeError)
    const nullPayloadRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: leadBearer },
      body: { mode: 'STRICT', payload: null },
    });
    assert.equal(nullPayloadRes.statusCode, 422);
    assert.equal((nullPayloadRes.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');

    // 3. NO ONE (not even PROJECT_LEAD) can overwrite an existing ARCHIVED pin -> 422 ANNOTATION_ARCHIVED_IMMUTABLE
    const overwriteArchived = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: baseExport([makeAnn('ann-archived-lock', 'user-lead-nekover2')]),
      },
    });
    assert.equal(overwriteArchived.statusCode, 422);
    assert.equal((overwriteArchived.body as any).itemErrors[0].reasonCode, 'ANNOTATION_ARCHIVED_IMMUTABLE');

    // 4. REVIEWER cannot overwrite another user's existing pin -> 403 FORBIDDEN_OPERATION
    const reviewerOverwriteOther = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: hieuBearer },
      body: {
        mode: 'STRICT',
        payload: baseExport([makeAnn('ann-lead-open', 'user-ui-hieu')]),
      },
    });
    assert.equal(reviewerOverwriteOther.statusCode, 403);
    assert.equal((reviewerOverwriteOther.body as any).errorCode, 'FORBIDDEN_OPERATION');

    // 5. REVIEWER cannot forge authorId on newly created pins (server binds to actorId & actorName)
    const reviewerImportNew = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: hieuBearer },
      body: {
        mode: 'STRICT',
        payload: baseExport([makeAnn('ann-forged-attempt', 'user-lead-nekover2')]),
      },
    });
    assert.equal(reviewerImportNew.statusCode, 201);
    const createdByReviewer = (reviewerImportNew.body as any).annotations[0];
    assert.equal(createdByReviewer.authorId, hieuUser.id);
    assert.equal(createdByReviewer.authorName, hieuUser.name);

    // 6. PROJECT_LEAD import broadcasts annotation:updated & annotation:created to connected room subscribers
    const peerEvents: ServerRealtimeEvent[] = [];
    const joinAck = await app.realtimeGateway.joinModelRoom({
      socketId: 'sock-import-peer',
      auth: { token: leadToken },
      payload: { modelId: 'model-gltf-01' },
      onEvent: (evt) => peerEvents.push(evt),
    });
    assert.equal(joinAck.ok, true);

    const leadImport = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: baseExport([
          makeAnn('ann-lead-open', 'user-lead-nekover2'),
          makeAnn('ann-brand-new-import', 'user-3d-huy'),
        ]),
      },
    });
    assert.equal(leadImport.statusCode, 201);
    assert.equal(peerEvents.length, 2);
    assert.equal(peerEvents[0]?.type, 'annotation:updated');
    if (peerEvents[0]?.type === 'annotation:updated') {
      assert.equal(peerEvents[0].previousVersion, 2);
      assert.equal(peerEvents[0].annotation.version, 3);
    }
    assert.equal(peerEvents[1]?.type, 'annotation:created');
    if (peerEvents[1]?.type === 'annotation:created') {
      assert.equal(peerEvents[1].annotation.id, 'ann-brand-new-import');
    }

    // 7. Typed ImportVersionGuardError from bulkReplaceOrInsert maps cleanly to 409 CONCURRENCY_CONFLICT (not 500)
    const origBulk = app.annotationRepo.bulkReplaceOrInsert.bind(app.annotationRepo);
    app.annotationRepo.bulkReplaceOrInsert = async () => {
      throw new ImportVersionGuardError('ann-lead-open', 'opaque conflict signal');
    };
    try {
      const conflictImport = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/models/model-gltf-01/import',
        headers: { authorization: leadBearer },
        body: {
          mode: 'STRICT',
          payload: baseExport([makeAnn('ann-lead-open', 'user-lead-nekover2')]),
        },
      });
      assert.equal(conflictImport.statusCode, 409);
      assert.equal((conflictImport.body as any).errorCode, 'CONCURRENCY_CONFLICT');
    } finally {
      app.annotationRepo.bulkReplaceOrInsert = origBulk;
    }

    // 8. Typed ImportPersistenceValidationError maps cleanly to 422 IMPORT_VALIDATION_FAILED
    app.annotationRepo.bulkReplaceOrInsert = async () => {
      throw new ImportPersistenceValidationError([
        {
          index: 0,
          annotationId: 'ann-lead-open',
          reasonCode: 'INVALID_SCHEMA',
          message: 'Persistence constraint check failed.',
        },
      ]);
    };
    try {
      const persistenceValidationRes = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/models/model-gltf-01/import',
        headers: { authorization: leadBearer },
        body: {
          mode: 'STRICT',
          payload: baseExport([makeAnn('ann-lead-open', 'user-lead-nekover2')]),
        },
      });
      assert.equal(persistenceValidationRes.statusCode, 422);
      assert.equal((persistenceValidationRes.body as any).errorCode, 'IMPORT_VALIDATION_FAILED');
      assert.equal((persistenceValidationRes.body as any).itemErrors[0].annotationId, 'ann-lead-open');
    } finally {
      app.annotationRepo.bulkReplaceOrInsert = origBulk;
    }
  });

  it('7. [P0-6] room:join handles >1,000 pins (1,250 pins) without false annotation:deleted and rejects >10,000 knownVersions keys', async () => {
    const app = new SpriterApiApplication();
    const leadLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const token = (leadLogin.body as any).accessToken as string;

    const TOTAL_PINS = 1_250;
    const knownVersions: Record<string, number> = {};
    for (let i = 1; i <= TOTAL_PINS; i++) {
      const id = `pin-${String(i).padStart(4, '0')}`;
      app.annotationRepo.seedRecord({
        id,
        model_id: 'model-gltf-01',
        author_id: 'user-lead-nekover2',
        status: 'OPEN',
        version: i === 1249 ? 2 : 1,
        position: [i * 0.01, 0, 0],
        normal: [0, 1, 0],
        camera_state: { position: [0, 2, 5], target: [0, 0, 0] },
        comments: [],
        updated_at: '2026-12-20T00:00:00.000Z',
      });
      knownVersions[id] = 1; // Client still has v1 for pin-1249
    }
    knownVersions['pin-actually-deleted'] = 1;

    const catchUpDeletedIds: string[] = [];
    const ack = await app.realtimeGateway.joinModelRoom({
      socketId: 'sock-scale-1250',
      auth: { token },
      payload: { modelId: 'model-gltf-01', knownVersions },
      onCatchUpEvent: (evt) => {
        if (evt.type === 'annotation:deleted') {
          catchUpDeletedIds.push(evt.annotationId);
        }
      },
    });

    assert.equal(ack.ok, true);
    assert.equal(ack.missedAnnotations?.length, 1);
    assert.equal(ack.missedAnnotations?.[0]?.id, 'pin-1249');
    assert.equal(ack.missedAnnotations?.[0]?.version, 2);
    assert.deepEqual(
      catchUpDeletedIds,
      ['pin-actually-deleted'],
      'Pins #1001..#1250 MUST NOT be falsely reported as deleted',
    );

    // Export also paginates all 1,250 pins without truncating at 1,000
    const exported = await app.annotationService.exportModelAnnotations('model-gltf-01');
    assert.equal(exported.status, 'OK');
    if (exported.status === 'OK') {
      assert.equal(exported.data.annotations.length, TOTAL_PINS);
    }

    // DoS guard: >10,000 knownVersions keys rejected
    const oversizedKnown: Record<string, number> = {};
    for (let i = 0; i <= MAX_KNOWN_VERSIONS_KEYS; i++) {
      oversizedKnown[`k-${i}`] = 1;
    }
    const dosAck = await app.realtimeGateway.joinModelRoom({
      socketId: 'sock-dos',
      auth: { token },
      payload: { modelId: 'model-gltf-01', knownVersions: oversizedKnown },
    });
    assert.equal(dosAck.ok, false);
  });

  it('8. [P1-2 & P1-6] deleteAnnotation logs DELETED (not UPDATED), startSpriterHttpServer manages purgeWorker lifecycle & security headers, and Socket.io rejects expired JWT on room:join', async () => {
    let clockNow = new Date('2026-12-20T00:00:00.000Z');
    const customApp = new SpriterApiApplication({
      clock: { now: () => clockNow },
      recordPublishedHistory: false,
    });
    assert.equal(customApp.purgeWorker.isRunning(), false);

    const { server, close } = startSpriterHttpServer(0, { app: customApp });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let socket: Socket | null = null;
    try {
      // purgeWorker is running while HTTP server is active
      assert.equal(customApp.purgeWorker.isRunning(), true);

      // Security headers present on responses
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');

      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'lead@spriter.local', password: 'SpriterLead#2026' }),
      });
      const token = ((await loginRes.json()) as { accessToken: string }).accessToken;

      // Create & delete annotation -> audit log outcome is DELETED, NOT UPDATED
      const createRes = await fetch(`${baseUrl}/api/v1/models/model-gltf-01/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          position: [0, 1, 0],
          normal: [0, 1, 0],
          cameraState: { position: [1, 2, 3], target: [0, 1, 0] },
          initialComment: 'Annotation to verify DELETED telemetry outcome.',
        }),
      });
      const created = (await createRes.json()) as { id: string };

      const delRes = await fetch(`${baseUrl}/api/v1/annotations/${created.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(delRes.status, 200);

      const deleteLog = customApp.annotationService
        .getOperationalLogs()
        .find((l) => l.outcome === 'DELETED');
      assert.ok(deleteLog, 'Delete must record DELETED audit outcome');

      const metricsRes = await fetch(`${baseUrl}/api/v1/metrics`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(metricsRes.status, 200);
      const telemetry = (await metricsRes.json()) as {
        updatedCount: number;
        totalPatchAttempts: number;
        totalAuditEvents: number;
      };
      assert.equal(telemetry.updatedCount, 0, 'DELETE must not inflate updatedCount');
      assert.equal(telemetry.totalPatchAttempts, 0, 'DELETE must not dilute totalPatchAttempts');
      assert.equal(telemetry.totalAuditEvents, 2); // CREATED + DELETED

      // Connect Socket.io while token is valid
      socket = createSocketClient(baseUrl, {
        auth: { token },
        reconnection: false,
        transports: ['websocket'],
      });
      await waitForEvent<void>(socket, 'connect');

      const validJoin = await new Promise<RoomJoinAck>((resolve) => {
        socket!.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
      });
      assert.equal(validJoin.ok, true);

      // Advance clock past JWT 24h TTL -> subsequent room:join MUST fail with UNAUTHORIZED
      clockNow = new Date(clockNow.getTime() + (ACCESS_TOKEN_TTL_SECONDS + 5) * 1000);
      const expiredJoin = await new Promise<RoomJoinAck>((resolve) => {
        socket!.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
      });
      assert.equal(expiredJoin.ok, false);
      assert.equal(expiredJoin.errorCode, 'UNAUTHORIZED');
    } finally {
      socket?.disconnect();
      await close();
    }

    // purgeWorker stopped cleanly on server close
    assert.equal(customApp.purgeWorker.isRunning(), false);
  });

  it('9. [P2-2] createAnnotation returns 404 MODEL_NOT_FOUND for unknown models and maps SurfacePick errors accurately', async () => {
    const app = new SpriterApiApplication();
    const loginRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const bearer = `Bearer ${(loginRes.body as any).accessToken}`;

    // 1. Unknown modelId -> 404 MODEL_NOT_FOUND
    const missingModel = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-does-not-exist/annotations',
      headers: { authorization: bearer },
      body: {
        position: [0, 1, 0],
        normal: [0, 1, 0],
        cameraState: { position: [1, 2, 3], target: [0, 1, 0] },
        initialComment: 'Should fail with 404 MODEL_NOT_FOUND.',
      },
    });
    assert.equal(missingModel.statusCode, 404);
    assert.equal((missingModel.body as any).errorCode, 'MODEL_NOT_FOUND');

    // 2. Non-unit normal -> 422 INVALID_UNIT_NORMAL_VECTOR
    const badNormal = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/annotations',
      headers: { authorization: bearer },
      body: {
        position: [0, 1, 0],
        normal: [0, 5, 0],
        cameraState: { position: [1, 2, 3], target: [0, 1, 0] },
        initialComment: 'Non-unit normal vector check.',
      },
    });
    assert.equal(badNormal.statusCode, 422);
    assert.equal((badNormal.body as any).errorCode, 'INVALID_UNIT_NORMAL_VECTOR');

    // 3. Invalid position -> 422 VALIDATION_FAILED (NOT INVALID_UNIT_NORMAL_VECTOR)
    const badPosition = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/annotations',
      headers: { authorization: bearer },
      body: {
        position: [NaN, 1, 0],
        normal: [0, 1, 0],
        cameraState: { position: [1, 2, 3], target: [0, 1, 0] },
        initialComment: 'Bad position tuple check.',
      },
    });
    assert.equal(badPosition.statusCode, 422);
    assert.equal((badPosition.body as any).errorCode, 'VALIDATION_FAILED');

    // 4. Invalid cameraState -> 422 VALIDATION_FAILED (NOT INVALID_UNIT_NORMAL_VECTOR)
    const badCamera = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/annotations',
      headers: { authorization: bearer },
      body: {
        position: [0, 1, 0],
        normal: [0, 1, 0],
        cameraState: { position: [1, 2], target: [0, 1, 0] },
        initialComment: 'Bad cameraState tuple check.',
      },
    });
    assert.equal(badCamera.statusCode, 422);
    assert.equal((badCamera.body as any).errorCode, 'VALIDATION_FAILED');

    // Direct ModelService purity check (constructor requires injected ports)
    const modelSvc = new ModelService(
      new InMemoryModelRepository(),
      new S3CompatiblePresignerAdapter(),
    );
    const existingModel = await modelSvc.getModelById('model-gltf-01');
    assert.equal(existingModel.status, 'OK');
  });

  it('10. [Review Polish] Prevents comment author spoofing on /import for REVIEWER while preserving existing comments and PROJECT_LEAD fidelity', async () => {
    const app = new SpriterApiApplication();
    const hieuLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
    });
    const hieuBearer = `Bearer ${(hieuLogin.body as any).accessToken}`;
    const hieuUser = (hieuLogin.body as any).user;

    const leadLogin = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const leadBearer = `Bearer ${(leadLogin.body as any).accessToken}`;

    const modelHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    // Seed an existing Hieu-authored annotation that already has a comment from Tech Lead
    app.annotationRepo.seedRecord({
      id: 'ann-hieu-own',
      model_id: 'model-gltf-01',
      author_id: hieuUser.id,
      author_name: hieuUser.name,
      status: 'OPEN',
      version: 1,
      position: [1, 0, 0],
      normal: [0, 1, 0],
      camera_state: { position: [2, 2, 2], target: [1, 0, 0] },
      comments: [
        {
          id: 'cmt-existing-lead',
          annotationId: 'ann-hieu-own',
          authorId: 'user-lead-nekover2',
          authorName: 'Nekover2 (Tech Lead)',
          content: 'Original lead comment that must stay immutable.',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      updated_at: '2026-12-20T00:00:00.000Z',
    });

    const wrapExport = (annotations: ExportFileV1['annotations']): ExportFileV1 => ({
      schemaVersion: '1.0',
      exportedAt: '2026-12-20T01:00:00.000Z',
      modelMeta: { name: 'turbine_housing_v1.glb', fileHash: modelHash },
      annotations,
    });

    // Case A: REVIEWER imports a NEW annotation with a forged comment claiming to be from Tech Lead
    const reviewerNewRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: hieuBearer },
      body: {
        mode: 'STRICT',
        payload: wrapExport([
          {
            id: 'ann-reviewer-new-cmt',
            modelId: 'model-gltf-01',
            authorId: 'user-lead-nekover2',
            authorName: 'Spoofed Lead',
            status: 'OPEN',
            version: 1,
            position: [0, 1, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [0, 1, 0] },
            comments: [
              {
                id: 'cmt-spoofed-new',
                authorId: 'user-lead-nekover2',
                authorName: 'Spoofed Lead Name',
                content: 'Fake approval signed by Tech Lead.',
                createdAt: '2026-12-20T01:00:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T01:00:00.000Z',
          },
        ]),
      },
    });
    assert.equal(reviewerNewRes.statusCode, 201);
    const createdAnn = (reviewerNewRes.body as any).annotations[0];
    assert.equal(createdAnn.comments[0].authorId, hieuUser.id);
    assert.equal(createdAnn.comments[0].authorName, hieuUser.name);

    // Case B: REVIEWER updates own existing annotation: existing comment stays immutable, new comment binds to actor
    const reviewerUpdateRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: hieuBearer },
      body: {
        mode: 'STRICT',
        payload: wrapExport([
          {
            id: 'ann-hieu-own',
            modelId: 'model-gltf-01',
            authorId: hieuUser.id,
            status: 'IN_PROGRESS',
            version: 1,
            position: [1, 0, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [1, 0, 0] },
            comments: [
              {
                id: 'cmt-existing-lead',
                authorId: 'user-spoofed-someone-else',
                authorName: 'Tampered Name',
                content: 'Tampered content attempt.',
                createdAt: '2026-12-20T02:00:00.000Z',
              },
              {
                id: 'cmt-added-by-reviewer',
                authorId: 'user-3d-huy',
                authorName: 'Spoofed Huy',
                content: 'Newly added comment claiming to be Huy.',
                createdAt: '2026-12-20T02:05:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T02:05:00.000Z',
          },
        ]),
      },
    });
    assert.equal(reviewerUpdateRes.statusCode, 201);
    const updatedAnn = (reviewerUpdateRes.body as any).annotations[0];
    // Existing comment must be preserved immutably from storage
    assert.equal(updatedAnn.comments[0].id, 'cmt-existing-lead');
    assert.equal(updatedAnn.comments[0].authorId, 'user-lead-nekover2');
    assert.equal(updatedAnn.comments[0].authorName, 'Nekover2 (Tech Lead)');
    assert.equal(updatedAnn.comments[0].content, 'Original lead comment that must stay immutable.');
    // Newly added comment must be bound to actor (Hieu)
    assert.equal(updatedAnn.comments[1].id, 'cmt-added-by-reviewer');
    assert.equal(updatedAnn.comments[1].authorId, hieuUser.id);
    assert.equal(updatedAnn.comments[1].authorName, hieuUser.name);

    // Case C: REVIEWER calling service directly with actorName=undefined strips spoofed authorName completely
    const directServiceRes = await app.annotationService.importModelAnnotations(
      'model-gltf-01',
      hieuUser.id,
      {
        mode: 'STRICT',
        payload: wrapExport([
          {
            id: 'ann-reviewer-no-name',
            modelId: 'model-gltf-01',
            authorId: 'user-lead-nekover2',
            authorName: 'Spoofed Lead',
            status: 'OPEN',
            version: 1,
            position: [0, 2, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 2], target: [0, 2, 0] },
            comments: [
              {
                id: 'cmt-no-actor-name',
                authorId: 'user-lead-nekover2',
                authorName: 'Spoofed Lead Name',
                content: 'Should not retain spoofed authorName when actorName is undefined.',
                createdAt: '2026-12-20T03:00:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T03:00:00.000Z',
          },
        ]),
      },
      'REVIEWER',
      undefined,
    );
    assert.equal(directServiceRes.status, 'OK');
    if (directServiceRes.status === 'OK') {
      const cmt = directServiceRes.annotations[0]!.comments[0]!;
      assert.equal(cmt.authorId, hieuUser.id);
      assert.equal(cmt.authorName, undefined);
      assert.equal('authorName' in cmt, false);
    }

    // Case D: PROJECT_LEAD preserves imported comment authors for backup/restore fidelity
    const leadRestoreRes = await app.handleRequest({
      method: 'POST',
      path: '/api/v1/models/model-gltf-01/import',
      headers: { authorization: leadBearer },
      body: {
        mode: 'STRICT',
        payload: wrapExport([
          {
            id: 'ann-lead-restore',
            modelId: 'model-gltf-01',
            authorId: 'user-3d-huy',
            authorName: 'Hoàng Đức Huy (3D Viewport)',
            status: 'OPEN',
            version: 1,
            position: [0, 3, 0],
            normal: [0, 1, 0],
            cameraState: { position: [2, 3, 2], target: [0, 3, 0] },
            comments: [
              {
                id: 'cmt-restored-huy',
                authorId: 'user-3d-huy',
                authorName: 'Hoàng Đức Huy (3D Viewport)',
                content: 'Restored comment preserving original author.',
                createdAt: '2026-12-20T01:00:00.000Z',
              },
            ],
            updatedAt: '2026-12-20T01:00:00.000Z',
          },
        ]),
      },
    });
    assert.equal(leadRestoreRes.statusCode, 201);
    const restoredAnn = (leadRestoreRes.body as any).annotations[0];
    assert.equal(restoredAnn.comments[0].authorId, 'user-3d-huy');
    assert.equal(restoredAnn.comments[0].authorName, 'Hoàng Đức Huy (3D Viewport)');
  });

  it('11. [Review Polish] getRoomJoinSync uses batch findByIds (1 call) instead of N findById calls', async () => {
    const baseRepo = new InMemoryAnnotationRepository();
    for (let i = 1; i <= 5; i++) {
      baseRepo.seedRecord({
        id: `batch-pin-${i}`,
        model_id: 'model-gltf-01',
        author_id: 'user-lead-nekover2',
        status: 'OPEN',
        version: 2,
        position: [i, 0, 0],
        normal: [0, 1, 0],
        camera_state: { position: [0, 2, 5], target: [i, 0, 0] },
        comments: [],
        updated_at: '2026-12-20T00:00:00.000Z',
      });
    }

    let findByIdCalls = 0;
    let findByIdsCalls = 0;
    let receivedBatchIds: readonly string[] = [];

    const spyRepo: AnnotationRepositoryPort = {
      findModelById: (m) => baseRepo.findModelById(m),
      findById: async (id) => {
        findByIdCalls++;
        return baseRepo.findById(id);
      },
      findByIds: async (ids) => {
        findByIdsCalls++;
        receivedBatchIds = [...ids];
        // Return in reversed order to verify service restores deterministic order by missedIds
        const rows = await baseRepo.findByIds(ids);
        return rows.reverse();
      },
      listByModel: (m, opts) => baseRepo.listByModel(m, opts),
      listVersionIndex: (m) => baseRepo.listVersionIndex(m),
      insert: (r, a) => baseRepo.insert(r, a),
      updateIfVersion: (id, v, r, a) => baseRepo.updateIfVersion(id, v, r, a),
      deleteById: (id, a) => baseRepo.deleteById(id, a),
      bulkReplaceOrInsert: (m, recs, audits) => baseRepo.bulkReplaceOrInsert(m, recs, audits),
      appendAuditLog: (a) => baseRepo.appendAuditLog(a),
      getAuditLogs: () => baseRepo.getAuditLogs(),
      purgeExpiredAuditLogs: (now) => baseRepo.purgeExpiredAuditLogs(now),
    };

    const service = new AnnotationService(spyRepo);
    const syncOutcome = await service.getRoomJoinSync('model-gltf-01', {
      'batch-pin-1': 1,
      'batch-pin-2': 2, // up to date -> should not be fetched
      'batch-pin-3': 1,
      'batch-pin-deleted': 1,
    });

    assert.equal(syncOutcome.status, 'OK');
    if (syncOutcome.status === 'OK') {
      assert.equal(findByIdsCalls, 1, 'Expected a single batch findByIds call');
      assert.equal(findByIdCalls, 0, 'Expected zero individual findById calls when findByIds exists');
      assert.deepEqual(receivedBatchIds, [
        'batch-pin-1',
        'batch-pin-3',
        'batch-pin-4',
        'batch-pin-5',
      ]);
      assert.deepEqual(
        syncOutcome.missedAnnotations?.map((a) => a.id),
        ['batch-pin-1', 'batch-pin-3', 'batch-pin-4', 'batch-pin-5'],
        'Expected deterministic ordering preserved by missedIds',
      );
      assert.deepEqual(syncOutcome.deletedAnnotationIds, ['batch-pin-deleted']);
    }

    // Fallback check when custom repository omits optional findByIds
    const { findByIds: _omitted, ...legacyRepo } = spyRepo;
    findByIdCalls = 0;
    const fallbackService = new AnnotationService(legacyRepo);
    const fallbackOutcome = await fallbackService.getRoomJoinSync('model-gltf-01', {
      'batch-pin-1': 1,
      'batch-pin-2': 2,
      'batch-pin-3': 2,
      'batch-pin-4': 2,
      'batch-pin-5': 2,
    });
    assert.equal(fallbackOutcome.status, 'OK');
    assert.equal(findByIdCalls, 1);
  });

  describe('12. [P1] /import re-validates final records after stored comments are restored', () => {
    const SHORT_CONTENT = 'Too short';
    const MODEL_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    async function setupReviewerWithShortComment() {
      const app = new SpriterApiApplication();
      const login = await app.handleRequest({
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: 'hieu@spriter.local', password: 'SpriterUI#2026' },
      });
      const { accessToken, user } = login.body as any;
      app.annotationRepo.seedRecord({
        id: 'ann-short',
        model_id: 'model-gltf-01',
        author_id: user.id,
        author_name: user.name,
        status: 'OPEN',
        version: 1,
        position: [1, 0, 0],
        normal: [0, 1, 0],
        camera_state: { position: [2, 2, 2], target: [1, 0, 0] },
        comments: [
          {
            id: 'cmt-short',
            annotationId: 'ann-short',
            authorId: user.id,
            authorName: user.name,
            content: SHORT_CONTENT,
            createdAt: '2026-12-20T00:00:00.000Z',
          },
        ],
        updated_at: '2026-12-20T00:00:00.000Z',
      });

      const buildItem = (
        id: string,
        status: 'OPEN' | 'RESOLVED',
        comments: Array<{ id: string; content: string }>,
      ): ExportFileV1['annotations'][number] => ({
        id,
        modelId: 'model-gltf-01',
        authorId: user.id,
        status,
        version: 1,
        position: [1, 0, 0],
        normal: [0, 1, 0],
        cameraState: { position: [2, 2, 2], target: [1, 0, 0] },
        comments: comments.map((c) => ({
          ...c,
          authorId: user.id,
          createdAt: '2026-12-20T01:00:00.000Z',
        })),
        updatedAt: '2026-12-20T01:00:00.000Z',
      });
      const importItems = (annotations: ExportFileV1['annotations']) =>
        app.handleRequest({
          method: 'POST',
          path: '/api/v1/models/model-gltf-01/import',
          headers: { authorization: `Bearer ${accessToken}` },
          body: {
            mode: 'STRICT',
            payload: {
              schemaVersion: '1.0',
              exportedAt: '2026-12-20T01:00:00.000Z',
              modelMeta: { name: 'turbine_housing_v1.glb', fileHash: MODEL_HASH },
              annotations,
            },
          },
        });
      return { app, buildItem, importItems };
    }

    it('rejects RESOLVED backed only by a lengthened stored comment and rolls back the whole batch', async () => {
      const { app, buildItem, importItems } = await setupReviewerWithShortComment();
      const before = structuredClone(await app.annotationRepo.findById('ann-short'));

      const res = await importItems([
        buildItem('ann-valid-before', 'OPEN', []),
        buildItem('ann-short', 'RESOLVED', [
          { id: 'cmt-short', content: 'Lengthened in JSON to bypass the resolution rule.' },
        ]),
        buildItem('ann-valid-after', 'RESOLVED', [
          { id: 'cmt-valid', content: 'Valid explanation for this new pin.' },
        ]),
      ]);

      assert.equal(res.statusCode, 422);
      const body = res.body as any;
      assert.equal(body.errorCode, 'IMPORT_VALIDATION_FAILED');
      assert.deepEqual(
        body.itemErrors.map((e: any) => [e.index, e.annotationId, e.reasonCode]),
        [[1, 'ann-short', 'MISSING_RESOLUTION_COMMENT']],
      );
      assert.deepEqual(await app.annotationRepo.findById('ann-short'), before);
      assert.equal(await app.annotationRepo.findById('ann-valid-before'), undefined);
      assert.equal(await app.annotationRepo.findById('ann-valid-after'), undefined);
      assert.equal(app.annotationRepo.getAuditLogs().length, 0);
      assert.equal(app.publishedEvents.length, 0);
    });

    it('accepts RESOLVED when a new valid comment accompanies the stored short comment', async () => {
      const { app, buildItem, importItems } = await setupReviewerWithShortComment();

      const res = await importItems([
        buildItem('ann-short', 'RESOLVED', [
          { id: 'cmt-short', content: SHORT_CONTENT },
          { id: 'cmt-new-valid', content: 'Fillet radius corrected in revision 2.' },
        ]),
      ]);

      assert.equal(res.statusCode, 201);
      const stored = await app.annotationRepo.findById('ann-short');
      assert.equal(stored?.status, 'RESOLVED');
      assert.equal(stored?.version, 2);
      assert.deepEqual(
        stored?.comments.map((c) => c.content),
        [SHORT_CONTENT, 'Fillet radius corrected in revision 2.'],
      );
    });
  });

  describe('13. [P2] room:join reports pins deleted between listVersionIndex() and the snapshot fetch', () => {
    for (const lookup of ['findByIds', 'findById'] as const) {
      it(`emits annotation:deleted for a known pin deleted before ${lookup}()`, async () => {
        const baseRepo = new InMemoryAnnotationRepository();
        const seedPin = (id: string, modelId = 'model-gltf-01') =>
          baseRepo.seedRecord({
            id,
            model_id: modelId,
            author_id: 'user-lead-nekover2',
            status: 'OPEN',
            version: 2,
            position: [0, 0, 0],
            normal: [0, 1, 0],
            comments: [],
            updated_at: '2026-12-20T00:00:00.000Z',
          });
        for (const id of ['pin-alive', 'pin-moved', 'pin-raced', 'pin-raced-unknown']) {
          seedPin(id);
        }

        const racingRepo: AnnotationRepositoryPort = {
          findModelById: (m) => baseRepo.findModelById(m),
          findById: (id) => baseRepo.findById(id),
          ...(lookup === 'findByIds'
            ? { findByIds: (ids: readonly string[]) => baseRepo.findByIds(ids) }
            : {}),
          listByModel: (m, opts) => baseRepo.listByModel(m, opts),
          listVersionIndex: async (m) => {
            const index = await baseRepo.listVersionIndex(m);
            // Concurrent writers commit right after the version index was read.
            for (const id of ['pin-raced', 'pin-raced-unknown']) {
              await baseRepo.deleteById(id, {
                eventId: `evt-${id}`,
                annotationId: id,
                actorId: 'user-lead-nekover2',
                outcome: 'DELETED',
                expectedVersion: 2,
                actualVersion: 3,
                createdAt: '2026-12-20T00:00:00.000Z',
                expiresAt: '2026-12-27T00:00:00.000Z',
              });
            }
            seedPin('pin-moved', 'model-other');
            return index;
          },
          insert: (r, a) => baseRepo.insert(r, a),
          updateIfVersion: (id, v, r, a) => baseRepo.updateIfVersion(id, v, r, a),
          deleteById: (id, a) => baseRepo.deleteById(id, a),
          bulkReplaceOrInsert: (m, recs, audits) => baseRepo.bulkReplaceOrInsert(m, recs, audits),
          appendAuditLog: (a) => baseRepo.appendAuditLog(a),
          getAuditLogs: () => baseRepo.getAuditLogs(),
          purgeExpiredAuditLogs: (now) => baseRepo.purgeExpiredAuditLogs(now),
        };

        const app = new SpriterApiApplication();
        const login = await app.handleRequest({
          method: 'POST',
          path: '/api/v1/auth/login',
          body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
        });
        app.realtimeGateway.bindServices({
          authService: app.authService,
          annotationService: new AnnotationService(racingRepo),
        });

        const deletedEventIds: string[] = [];
        const ack = await app.realtimeGateway.joinModelRoom({
          socketId: `sock-race-${lookup}`,
          auth: { token: (login.body as any).accessToken },
          payload: {
            modelId: 'model-gltf-01',
            knownVersions: {
              'pin-alive': 1,
              'pin-moved': 1,
              'pin-raced': 1,
              'pin-deleted-offline': 1,
            },
          },
          onCatchUpEvent: (evt) => {
            if (evt.type === 'annotation:deleted') deletedEventIds.push(evt.annotationId);
          },
        });

        assert.equal(ack.ok, true);
        assert.deepEqual(
          ack.missedAnnotations?.map((a) => a.id),
          ['pin-alive'],
        );
        // `pin-raced-unknown` was never known to this client, so it must not be reported.
        assert.deepEqual(deletedEventIds.sort(), ['pin-deleted-offline', 'pin-moved', 'pin-raced']);
      });
    }
  });
});
