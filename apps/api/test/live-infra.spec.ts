import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { io as createSocketClient, type Socket } from 'socket.io-client';
import type { RoomJoinAck, ServerRealtimeEvent } from '@spriter/shared';
import { SpriterApiApplication } from '../src/http/app-router.ts';
import { InMemoryAnnotationRepository } from '../src/modules/annotations/adapters/in-memory.repository.ts';
import {
  PostgresAnnotationRepository,
  type SqlExecutorPort,
} from '../src/modules/annotations/adapters/postgres.repository.ts';
import { SocketRealtimeGateway } from '../src/modules/annotations/adapters/socket-realtime.gateway.ts';
import { InMemoryUserRepository } from '../src/modules/auth/adapters/in-memory-user.repository.ts';
import type { UserRepositoryPort } from '../src/modules/auth/domain/ports.ts';
import { S3CompatiblePresignerAdapter } from '../src/modules/models/adapters/s3-presigned-storage.adapter.ts';
import { isDirectExecutionEntrypoint, startSpriterHttpServer } from '../src/server.ts';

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

describe('@spriter/api — Live Socket.io, SigV4 MinIO Presigner & updatedAfter Boundary', () => {
  // `node --test` reads this process's stdout as a binary stream of v8-serialized report frames.
  // On Node 22, text sharing a pipe chunk with a preceding frame is parsed as another frame header:
  // the bytes of `🚀 ` in the startSpriterHttpServer() banner become a negative length, and the
  // runner fails the file with "Unable to deserialize cloned data". Send in-process logs to stderr.
  let consoleLogMock: { mock: { restore(): void } } | undefined;
  before(() => {
    consoleLogMock = mock.method(console, 'log', console.error);
  });
  after(() => {
    consoleLogMock?.mock.restore();
  });

  it('1. Live Socket.io server enforces JWT handshake auth, room:join catch-up, room switching, and exact-once realtime broadcast over TCP', async () => {
    const { server, app, close } = startSpriterHttpServer(0);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const socketsToClose: Socket[] = [];
    try {
      // Login Hieu (Client A) and Huy (Client B) over real HTTP
      const loginHieu = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'hieu@spriter.local', password: 'SpriterUI#2026' }),
      });
      assert.equal(loginHieu.status, 200);
      const hieuToken = ((await loginHieu.json()) as { accessToken: string }).accessToken;

      const loginHuy = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'huy@spriter.local', password: 'Spriter3D#2026' }),
      });
      assert.equal(loginHuy.status, 200);
      const huyToken = ((await loginHuy.json()) as { accessToken: string }).accessToken;

      // 1. Handshake without token or with invalid JWT must fail with UNAUTHORIZED
      const badSocket = createSocketClient(baseUrl, {
        auth: { token: 'not-a-valid-jwt' },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(badSocket);
      const connectErr = await waitForEvent<Error>(badSocket, 'connect_error');
      assert.equal(connectErr.message, 'UNAUTHORIZED');
      badSocket.disconnect();

      // 2. Valid JWT connects and joins model:model-gltf-01
      const clientB = createSocketClient(baseUrl, {
        auth: { token: huyToken },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(clientB);
      await waitForEvent<void>(clientB, 'connect');

      // Unknown model rejected cleanly
      const missingModelAck = await new Promise<RoomJoinAck>((resolve) => {
        clientB.emit('room:join', { modelId: 'model-does-not-exist' }, resolve);
      });
      assert.equal(missingModelAck.ok, false);
      assert.equal(missingModelAck.errorCode, 'MODEL_NOT_FOUND');

      const joinAck = await new Promise<RoomJoinAck>((resolve) => {
        clientB.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
      });
      assert.equal(joinAck.ok, true);
      assert.equal(joinAck.room, 'model:model-gltf-01');

      // Track every received event on Client B to prove exact-once delivery
      const createdEvents: ServerRealtimeEvent[] = [];
      const commentEvents: ServerRealtimeEvent[] = [];
      clientB.on('annotation:created', (evt: ServerRealtimeEvent) => createdEvents.push(evt));
      clientB.on('comment:created', (evt: ServerRealtimeEvent) => commentEvents.push(evt));

      // 3. Client A creates annotation via real HTTP -> Client B receives `annotation:created`
      const waitCreated = waitForEvent<ServerRealtimeEvent>(clientB, 'annotation:created');
      const createRes = await fetch(`${baseUrl}/api/v1/models/model-gltf-01/annotations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${hieuToken}`,
        },
        body: JSON.stringify({
          position: [1.2, 0.5, -0.3],
          normal: [0, 1, 0],
          cameraState: { position: [3, 2, 4], target: [1.2, 0.5, -0.3] },
          meshName: 'IntakeValve',
          initialComment: 'Live Socket.io broadcast verification comment.',
        }),
      });
      assert.equal(createRes.status, 201);
      const createdAnn = (await createRes.json()) as { id: string; version: number };

      const evtCreated = await waitCreated;
      assert.equal(evtCreated.type, 'annotation:created');
      if (evtCreated.type === 'annotation:created') {
        assert.equal(evtCreated.annotation.id, createdAnn.id);
        assert.equal(evtCreated.annotation.version, 1);
      }

      // 4. Client A adds a comment -> Client B receives `comment:created` (v2)
      const waitComment = waitForEvent<ServerRealtimeEvent>(clientB, 'comment:created');
      const commentRes = await fetch(`${baseUrl}/api/v1/annotations/${createdAnn.id}/comments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${hieuToken}`,
        },
        body: JSON.stringify({ content: 'Second comment over live HTTP to trigger Socket.io.' }),
      });
      assert.equal(commentRes.status, 201);

      const evtComment = await waitComment;
      assert.equal(evtComment.type, 'comment:created');
      if (evtComment.type === 'comment:created') {
        assert.equal(evtComment.annotationId, createdAnn.id);
        assert.equal(evtComment.previousVersion, 1);
        assert.equal(evtComment.annotationVersion, 2);
      }

      // Verify exact-once delivery (no duplicate from in-process + externalIo)
      assert.equal(createdEvents.length, 1);
      assert.equal(commentEvents.length, 1);

      // 5. Reconnecting Client C supplies knownVersions={ [id]: 1 } -> receives missed v2 in ack
      const clientC = createSocketClient(baseUrl, {
        auth: { token: hieuToken },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(clientC);
      await waitForEvent<void>(clientC, 'connect');
      const catchUpAck = await new Promise<RoomJoinAck>((resolve) => {
        clientC.emit(
          'room:join',
          { modelId: 'model-gltf-01', knownVersions: { [createdAnn.id]: 1 } },
          resolve,
        );
      });
      assert.equal(catchUpAck.ok, true);
      assert.equal(catchUpAck.missedAnnotations?.length, 1);
      assert.equal(catchUpAck.missedAnnotations?.[0]?.id, createdAnn.id);
      assert.equal(catchUpAck.missedAnnotations?.[0]?.version, 2);

      // 6. Switching to a second model leaves model:model-gltf-01
      app.annotationRepo.seedModel({
        id: 'model-gltf-02',
        name: 'wing_spar.glb',
        fileHash: 'b'.repeat(64),
      });
      const switchAck = await new Promise<RoomJoinAck>((resolve) => {
        clientB.emit('room:join', { modelId: 'model-gltf-02' }, resolve);
      });
      assert.equal(switchAck.ok, true);
      assert.equal(switchAck.room, 'model:model-gltf-02');

      const postSwitchRes = await fetch(`${baseUrl}/api/v1/models/model-gltf-01/annotations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${hieuToken}`,
        },
        body: JSON.stringify({
          position: [0, 0, 0],
          normal: [0, 1, 0],
          cameraState: { position: [2, 2, 2], target: [0, 0, 0] },
          initialComment: 'Should not reach clientB after switching away from model-gltf-01.',
        }),
      });
      assert.equal(postSwitchRes.status, 201);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(createdEvents.length, 1);

      // 7. Live server disables in-memory published history retention so RAM never grows unboundedly
      assert.equal(app.realtimeGateway.getPublishedHistory().length, 0);
      assert.equal(app.publishedEvents.length, 0);
    } finally {
      for (const s of socketsToClose) {
        s.disconnect();
      }
      await close();
    }
  });

  it('2. Socket.io handshake (io.use) and room:join catch DB exceptions cleanly without unhandled rejections or hanging clients', async () => {
    const baseUserRepo = new InMemoryUserRepository();
    let failFindById = false;

    const faultInjectableUserRepo: UserRepositoryPort = {
      findByEmail: (email) => baseUserRepo.findByEmail(email),
      insert: (user) => baseUserRepo.insert(user),
      async findById(id) {
        if (failFindById) {
          throw new Error('ECONNREFUSED: PostgreSQL connection lost during user lookup');
        }
        return baseUserRepo.findById(id);
      },
    };

    const customApp = new SpriterApiApplication({
      userRepo: faultInjectableUserRepo,
      recordPublishedHistory: false,
    });
    const { server, close } = startSpriterHttpServer(0, { app: customApp });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const socketsToClose: Socket[] = [];
    try {
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'huy@spriter.local', password: 'Spriter3D#2026' }),
      });
      assert.equal(loginRes.status, 200);
      const validToken = ((await loginRes.json()) as { accessToken: string }).accessToken;

      // Case A: userRepo.findById throws during Socket.io handshake -> client receives UNAUTHORIZED, 0 unhandled rejections
      failFindById = true;
      const failingHandshakeSocket = createSocketClient(baseUrl, {
        auth: { token: validToken },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(failingHandshakeSocket);
      const handshakeErr = await waitForEvent<Error>(failingHandshakeSocket, 'connect_error');
      assert.equal(handshakeErr.message, 'UNAUTHORIZED');
      failingHandshakeSocket.disconnect();

      // Case B: DB recovers -> client connects; then DB fails during room:join -> ack resolves ok:false without hanging
      failFindById = false;
      const client = createSocketClient(baseUrl, {
        auth: { token: validToken },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(client);
      await waitForEvent<void>(client, 'connect');

      // Fault 1 during room:join: userRepo.findById throws -> ack returns ok:false, errorCode:'UNAUTHORIZED'
      failFindById = true;
      const authFailureAck = await new Promise<RoomJoinAck>((resolve) => {
        client.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
      });
      assert.equal(authFailureAck.ok, false);
      assert.equal(authFailureAck.errorCode, 'UNAUTHORIZED');
      failFindById = false;

      // Fault 2 during room:join: exportModelAnnotations throws -> ack returns ok:false promptly
      const originalExport = customApp.annotationService.exportModelAnnotations.bind(
        customApp.annotationService,
      );
      customApp.annotationService.exportModelAnnotations = async () => {
        throw new Error('ETIMEDOUT: query timeout while reading annotations');
      };
      try {
        const exportFailureAck = await new Promise<RoomJoinAck>((resolve) => {
          client.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
        });
        assert.equal(exportFailureAck.ok, false);
        assert.equal(exportFailureAck.room, '');
      } finally {
        customApp.annotationService.exportModelAnnotations = originalExport;
      }

      // Server remains completely healthy once DB recovers
      const recoveredAck = await new Promise<RoomJoinAck>((resolve) => {
        client.emit('room:join', { modelId: 'model-gltf-01' }, resolve);
      });
      assert.equal(recoveredAck.ok, true);
      assert.equal(recoveredAck.room, 'model:model-gltf-01');

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      for (const s of socketsToClose) {
        s.disconnect();
      }
      await close();
    }
  });

  it('3. SocketRealtimeGateway & SpriterApiApplication bound event history (FIFO cap) and support recordHistory:false with 0 retained events', async () => {
    const makeDeletedEvent = (idx: number): ServerRealtimeEvent => ({
      type: 'annotation:deleted',
      eventId: `evt-${idx}`,
      modelId: 'model-1',
      emittedAt: '2026-12-12T00:00:00.000Z',
      annotationId: `ann-${idx}`,
    });

    // Bounded history (FIFO ring cap of 3)
    const boundedGateway = new SocketRealtimeGateway({ maxHistorySize: 3 });
    for (let i = 1; i <= 7; i += 1) {
      boundedGateway.publishToModelRoom('model-1', makeDeletedEvent(i));
    }
    assert.equal(boundedGateway.getPublishedHistory().length, 3);
    assert.deepEqual(
      boundedGateway.getPublishedHistory().map((item) => item.event.eventId),
      ['evt-5', 'evt-6', 'evt-7'],
    );

    // Disabled history (live server mode) still broadcasts to externalIo with 0 memory retention
    const emitted: string[] = [];
    const liveGateway = new SocketRealtimeGateway({ recordHistory: false });
    liveGateway.attachExternalIo({
      to(room) {
        return {
          emit(eventName, payload) {
            emitted.push(`${room}:${eventName}:${(payload as ServerRealtimeEvent).eventId}`);
          },
        };
      },
    });
    liveGateway.publishToModelRoom('model-1', makeDeletedEvent(99));
    assert.equal(liveGateway.getPublishedHistory().length, 0);
    assert.deepEqual(emitted, ['model:model-1:annotation:deleted:evt-99']);

    // SpriterApiApplication.publishedEvents also enforces FIFO maxHistorySize cap
    const cappedApp = new SpriterApiApplication({ maxHistorySize: 2 });
    const loginRes = await cappedApp.handleRequest({
      method: 'POST',
      path: '/api/v1/auth/login',
      body: { email: 'lead@spriter.local', password: 'SpriterLead#2026' },
    });
    const bearer = `Bearer ${(loginRes.body as { accessToken: string }).accessToken}`;
    const createdIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const res = await cappedApp.handleRequest({
        method: 'POST',
        path: '/api/v1/models/model-gltf-01/annotations',
        headers: { authorization: bearer },
        body: {
          position: [i, 0, 0],
          normal: [0, 1, 0],
          cameraState: { position: [i, 2, 4], target: [i, 0, 0] },
          initialComment: `Bounded history verification pin #${i}.`,
        },
      });
      assert.equal(res.statusCode, 201);
      createdIds.push((res.body as { id: string }).id);
    }
    assert.equal(cappedApp.publishedEvents.length, 2);
    assert.deepEqual(
      cappedApp.publishedEvents.map((e) => (e.type === 'annotation:created' ? e.annotation.id : '')),
      createdIds.slice(-2),
    );
  });

  it('4. S3CompatiblePresignerAdapter matches official AWS S3 SigV4 documentation test vector and binds content-length on PUT', async () => {
    // Part A: Independent verification against AWS S3 Official Documentation Test Vector
    // ("Authenticating Requests: Using Query Parameters (AWS Signature Version 4) — Example: GET Object")
    const awsDocVectorAdapter = new S3CompatiblePresignerAdapter(
      'https://examplebucket.s3.amazonaws.com',
      '', // virtual-hosted bucket in endpoint host
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'AKIAIOSFODNN7EXAMPLE',
      'us-east-1',
      () => new Date('2013-05-24T00:00:00.000Z'),
    );
    const awsVectorUrl = new URL(
      await awsDocVectorAdapter.createPresignedGetUrl({
        storageKey: 'test.txt',
        expiresInSeconds: 86_400,
      }),
    );
    assert.equal(awsVectorUrl.origin, 'https://examplebucket.s3.amazonaws.com');
    assert.equal(awsVectorUrl.pathname, '/test.txt');
    assert.equal(
      awsVectorUrl.searchParams.get('X-Amz-Credential'),
      'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request',
    );
    assert.equal(awsVectorUrl.searchParams.get('X-Amz-Date'), '20130524T000000Z');
    assert.equal(awsVectorUrl.searchParams.get('X-Amz-Expires'), '86400');
    assert.equal(awsVectorUrl.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.equal(
      awsVectorUrl.searchParams.get('X-Amz-Signature'),
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );

    // Part B: MinIO docker-compose defaults + content-length cryptographic binding on PUT
    const fixedNow = new Date('2026-12-11T00:00:00.000Z');
    const adapter = new S3CompatiblePresignerAdapter(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => fixedNow,
    );

    const storageKey = 'models/model-1/rotor housing.glb';
    const putUrl4k = new URL(
      await adapter.createPresignedPutUrl({
        storageKey,
        fileSize: 4096,
        fileHash: 'a'.repeat(64),
        expiresInSeconds: 900,
      }),
    );
    const putUrl8k = new URL(
      await adapter.createPresignedPutUrl({
        storageKey,
        fileSize: 8192,
        fileHash: 'a'.repeat(64),
        expiresInSeconds: 900,
      }),
    );
    const getUrl = new URL(
      await adapter.createPresignedGetUrl({
        storageKey,
        expiresInSeconds: 900,
      }),
    );

    // Defaults match infra/docker-compose.yml (`localhost:9000`, bucket `models`, key `spriter_minio`)
    assert.equal(putUrl4k.origin, 'http://localhost:9000');
    assert.equal(putUrl4k.pathname, '/models/models/model-1/rotor%20housing.glb');
    assert.equal(putUrl4k.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    assert.equal(
      putUrl4k.searchParams.get('X-Amz-Credential'),
      'spriter_minio/20261211/us-east-1/s3/aws4_request',
    );
    assert.equal(putUrl4k.searchParams.get('X-Amz-Date'), '20261211T000000Z');
    assert.equal(putUrl4k.searchParams.get('X-Amz-Expires'), '900');
    assert.equal(putUrl4k.searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
    assert.equal(getUrl.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.match(putUrl4k.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);

    // Signing content-length means uploading a file with a different byte size fails SigV4 check
    assert.notEqual(
      putUrl4k.searchParams.get('X-Amz-Signature'),
      putUrl8k.searchParams.get('X-Amz-Signature'),
    );
    assert.notEqual(
      putUrl4k.searchParams.get('X-Amz-Signature'),
      getUrl.searchParams.get('X-Amz-Signature'),
    );
  });

  it('5. updatedAfter catch-up uses inclusive >= in both InMemory and Postgres repositories so same-ms writes are never missed', async () => {
    const repo = new InMemoryAnnotationRepository();
    const tBefore = '2026-12-11T05:00:00.099Z';
    const tExact = '2026-12-11T05:00:00.100Z';
    const tAfter = '2026-12-11T05:00:00.101Z';

    for (const [id, updatedAt] of [
      ['ann-before', tBefore],
      ['ann-exact', tExact],
      ['ann-after', tAfter],
    ] as const) {
      repo.seedRecord({
        id,
        model_id: 'model-gltf-01',
        author_id: 'user-ui-hieu',
        status: 'OPEN',
        version: 1,
        position: [0, 0, 0],
        normal: [0, 1, 0],
        comments: [],
        updated_at: updatedAt,
      });
    }

    const page = await repo.listByModel('model-gltf-01', { limit: 50, updatedAfter: tExact });
    assert.deepEqual(
      page.rows.map((r) => r.id),
      ['ann-after', 'ann-exact'],
    );
    assert.equal(page.totalCount, 2);

    // Verify Postgres SQL parity (`updated_at >= $3::timestamptz`)
    const sqls: string[] = [];
    const fakeSql: SqlExecutorPort = {
      async query(sql) {
        sqls.push(sql.replace(/\s+/g, ' ').trim());
        return { rows: [], rowCount: 0 };
      },
      async transaction(fn) {
        return fn(this);
      },
    };
    const pgRepo = new PostgresAnnotationRepository(fakeSql);
    await pgRepo.listByModel('model-gltf-01', { limit: 50, updatedAfter: tExact });
    assert.equal(sqls.length, 2);
    assert.ok(sqls[0]?.includes('updated_at >= $3::timestamptz'));
    assert.ok(sqls[1]?.includes('a.updated_at >= $3::timestamptz'));
  });

  it('6. Offline reconnect sync emits annotation:deleted for pins deleted while offline and delivers missed comments without spamming online peers', async () => {
    const { server, close } = startSpriterHttpServer(0);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const socketsToClose: Socket[] = [];
    try {
      // Session A (PROJECT_LEAD) and Session B (REVIEWER) log in
      const loginA = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'lead@spriter.local', password: 'SpriterLead#2026' }),
      });
      const tokenA = ((await loginA.json()) as { accessToken: string }).accessToken;

      const loginB = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'hieu@spriter.local', password: 'SpriterUI#2026' }),
      });
      const tokenB = ((await loginB.json()) as { accessToken: string }).accessToken;

      // Both Session A and Session B connect and join model-gltf-01
      const socketA = createSocketClient(baseUrl, {
        auth: { token: tokenA },
        reconnection: false,
        transports: ['websocket'],
      });
      const socketB = createSocketClient(baseUrl, {
        auth: { token: tokenB },
        reconnection: false,
        transports: ['websocket'],
      });
      socketsToClose.push(socketA, socketB);
      await Promise.all([waitForEvent<void>(socketA, 'connect'), waitForEvent<void>(socketB, 'connect')]);

      await new Promise<RoomJoinAck>((resolve) =>
        socketA.emit('room:join', { modelId: 'model-gltf-01' }, resolve),
      );
      await new Promise<RoomJoinAck>((resolve) =>
        socketB.emit('room:join', { modelId: 'model-gltf-01' }, resolve),
      );

      // Session A creates 2 pins (`pinToDelete` and `pinSurviving`) while both are online
      const createPin = async (label: string) => {
        const res = await fetch(`${baseUrl}/api/v1/models/model-gltf-01/annotations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({
            position: [0.5, 1.0, -0.2],
            normal: [0, 1, 0],
            cameraState: { position: [2, 2, 4], target: [0.5, 1.0, -0.2] },
            initialComment: `Initial pin creation for ${label} review.`,
          }),
        });
        assert.equal(res.status, 201);
        return (await res.json()) as { id: string; version: number };
      };

      const pinToDelete = await createPin('to-be-deleted-offline');
      const pinSurviving = await createPin('surviving-with-missed-comments');

      // Track deleted events received by online Session A vs reconnecting Session B
      const deletedOnA: string[] = [];
      const deletedOnB: string[] = [];
      socketA.on('annotation:deleted', (evt: ServerRealtimeEvent) => {
        if (evt.type === 'annotation:deleted') deletedOnA.push(evt.annotationId);
      });
      socketB.on('annotation:deleted', (evt: ServerRealtimeEvent) => {
        if (evt.type === 'annotation:deleted') deletedOnB.push(evt.annotationId);
      });

      // Session B goes OFFLINE
      socketB.disconnect();

      // While Session B is offline:
      // 1) Session A deletes `pinToDelete`
      const waitLiveDeleteOnA = waitForEvent<ServerRealtimeEvent>(socketA, 'annotation:deleted');
      const delRes = await fetch(`${baseUrl}/api/v1/annotations/${pinToDelete.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(delRes.status, 200);
      await waitLiveDeleteOnA;
      assert.deepEqual(deletedOnA, [pinToDelete.id]);
      assert.deepEqual(deletedOnB, []); // B was offline and missed the live delete broadcast

      // 2) Session A posts 2 comments on `pinSurviving` (v1 -> v2 -> v3)
      for (const idx of [1, 2]) {
        const cRes = await fetch(`${baseUrl}/api/v1/annotations/${pinSurviving.id}/comments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${tokenA}`,
          },
          body: JSON.stringify({ content: `Missed comment #${idx} posted while Session B was offline.` }),
        });
        assert.equal(cRes.status, 201);
      }

      // Session B comes back ONLINE and rejoins with its stale knownVersions ({ pinToDelete: 1, pinSurviving: 1 })
      socketB.connect();
      await waitForEvent<void>(socketB, 'connect');

      const waitCatchUpDeleteOnB = waitForEvent<ServerRealtimeEvent>(socketB, 'annotation:deleted');
      const rejoinAck = await new Promise<RoomJoinAck>((resolve) => {
        socketB.emit(
          'room:join',
          {
            modelId: 'model-gltf-01',
            knownVersions: {
              [pinToDelete.id]: 1,
              [pinSurviving.id]: 1,
            },
          },
          resolve,
        );
      });

      const catchUpDeletedEvt = await waitCatchUpDeleteOnB;
      assert.equal(catchUpDeletedEvt.type, 'annotation:deleted');
      if (catchUpDeletedEvt.type === 'annotation:deleted') {
        assert.equal(catchUpDeletedEvt.annotationId, pinToDelete.id);
        assert.equal(catchUpDeletedEvt.modelId, 'model-gltf-01');
      }
      assert.deepEqual(deletedOnB, [pinToDelete.id]);

      // Session B also receives the 2 missed comments on `pinSurviving` (version 3, 3 total comments)
      assert.equal(rejoinAck.ok, true);
      assert.equal(rejoinAck.missedAnnotations?.length, 1);
      assert.equal(rejoinAck.missedAnnotations?.[0]?.id, pinSurviving.id);
      assert.equal(rejoinAck.missedAnnotations?.[0]?.version, 3);
      assert.equal(rejoinAck.missedAnnotations?.[0]?.comments.length, 3);

      // Online Session A was NOT spammed with a second `annotation:deleted` when Session B reconnected
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(deletedOnA, [pinToDelete.id]);
    } finally {
      for (const s of socketsToClose) {
        s.disconnect();
      }
      await close();
    }
  });

  it('7. isDirectExecutionEntrypoint supports Windows/POSIX paths and launching `node apps/api/src/server.ts` keeps server alive with 200 /health', async () => {
    // Part A: Cross-platform Windows & POSIX entrypoint detection unit checks
    assert.equal(
      isDirectExecutionEntrypoint(
        'file:///C:/Users/H%E1%BB%93%20Tr%E1%BB%8Dng%20Hi%E1%BA%BFu/Spriter/apps/api/src/server.ts',
        'C:\\Users\\Hồ Trọng Hiếu\\Spriter\\apps\\api\\src\\server.ts',
        { platform: 'win32', cwd: 'C:\\Users\\Hồ Trọng Hiếu\\Spriter' },
      ),
      true,
    );
    // Relative forward-slash script argument as invoked by `npm run dev:api` ("node apps/api/src/server.ts") on Windows
    assert.equal(
      isDirectExecutionEntrypoint(
        'file:///C:/Projects/Spriter/apps/api/src/server.ts',
        'apps/api/src/server.ts',
        { platform: 'win32', cwd: 'c:\\projects\\spriter' },
      ),
      true,
    );
    // When imported from another file (such as a test file), returns false
    assert.equal(
      isDirectExecutionEntrypoint(
        'file:///C:/Projects/Spriter/apps/api/src/server.ts',
        'C:\\Projects\\Spriter\\apps\\api\\test\\live-infra.spec.ts',
        { platform: 'win32', cwd: 'C:\\Projects\\Spriter' },
      ),
      false,
    );
    assert.equal(isDirectExecutionEntrypoint(pathToFileURL(import.meta.filename).href, undefined), false);

    // Part B: Real subprocess launch matching `npm run dev:api` (`node apps/api/src/server.ts`)
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const child = spawn(process.execPath, ['apps/api/src/server.ts'], {
      cwd: repoRoot,
      env: { ...process.env, PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const listeningPort = await new Promise<number>((resolve, reject) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for dev:api server startup. stdout=${stdoutBuf} stderr=${stderrBuf}`,
            ),
          );
        }, 5_000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const match = /http:\/\/localhost:(\d+)/.exec(stdoutBuf);
          if (match) {
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          reject(
            new Error(
              `dev:api subprocess exited prematurely before opening HTTP port (code=${code}, signal=${signal}, stderr=${stderrBuf})`,
            ),
          );
        });
      });

      // Process stays alive (`exitCode === null`) and answers GET /health with 200 OK
      assert.equal(child.exitCode, null);
      const healthRes = await fetch(`http://127.0.0.1:${listeningPort}/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { status: string };
      assert.equal(healthBody.status, 'ok');
      assert.equal(child.exitCode, null);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          setTimeout(resolve, 1_500);
        });
      }
    }
  });
});
