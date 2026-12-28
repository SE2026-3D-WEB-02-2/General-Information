#!/usr/bin/env node
/**
 * Full-Stack E2E Smoke & Integration Harness (`npm run test:e2e`)
 *
 * Verifies the complete multi-user 3D design review lifecycle end-to-end across:
 *   - Real HTTP server (`startSpriterHttpServer(0)` or external `E2E_BASE_URL`)
 *   - Real `HttpAnnotationApi` + `ApiClientError`
 *   - Real `AnnotationWorkspaceStore`
 *   - Real `ThreeViewportBridge` + `evaluatePinDrag`
 *   - Real `AnnotationThreadPanelController`
 *   - Real `SocketRealtimeGateway` + `SocketRealtimeAdapter`
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { io as createLiveSocketClient } from 'socket.io-client';
import { MAX_API_JSON_BODY_BYTES } from '@spriter/shared';
import { startSpriterHttpServer } from '../apps/api/src/server.ts';
import { ApiClientError, HttpAnnotationApi } from '../apps/web/src/adapters/http-annotation-api.ts';
import { SocketRealtimeAdapter } from '../apps/web/src/adapters/socket-realtime-adapter.ts';
import { AnnotationWorkspaceStore } from '../apps/web/src/app/annotation-store.ts';
import { AnnotationThreadPanelController } from '../apps/web/src/features/annotations/AnnotationThreadController.ts';
import { ThreeViewportBridge } from '../apps/web/src/viewport/ThreeViewportBridge.ts';
import { evaluatePinDrag } from '../apps/web/src/viewport/pin-drag-guard.ts';

/**
 * In-process SocketLike bridge connecting `SocketRealtimeAdapter` directly to
 * the server's real `SocketRealtimeGateway` (`room:join` JWT auth + post-commit push).
 */
function createGatewaySocketBridge(gateway, socketId, accessToken) {
  const listeners = new Map();
  const receivedEvents = [];
  let joinedModelId = null;
  let resolveJoined;
  const joinedPromise = new Promise((resolve) => {
    resolveJoined = resolve;
  });

  const dispatch = (eventName, payload) => {
    const handlers = listeners.get(eventName);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      handler(payload);
    }
  };

  const socket = {
    connected: true,
    on(event, handler) {
      let handlers = listeners.get(event);
      if (!handlers) {
        handlers = new Set();
        listeners.set(event, handlers);
      }
      handlers.add(handler);
    },
    off(event, handler) {
      listeners.get(event)?.delete(handler);
    },
    emit(event, payload, ack) {
      if (event !== 'room:join') return;
      joinedModelId = payload.modelId;
      gateway
        .joinModelRoom({
          socketId,
          auth: { token: accessToken },
          payload,
          onEvent: (serverEvent) => {
            receivedEvents.push(serverEvent);
            dispatch(serverEvent.type, serverEvent);
          },
        })
        .then((response) => {
          ack(response);
          resolveJoined(response);
        })
        .catch((err) => {
          const failureAck = {
            ok: false,
            room: '',
            serverTime: new Date().toISOString(),
            errorCode: err instanceof Error ? err.message : 'ROOM_JOIN_FAILED',
          };
          ack(failureAck);
          resolveJoined(failureAck);
        });
    },
  };

  return {
    socket,
    joinedPromise,
    receivedEvents,
    leave() {
      if (joinedModelId) {
        gateway.leaveModelRoom(socketId, joinedModelId);
        joinedModelId = null;
      }
    },
  };
}

/**
 * Wraps real global `fetch` to record the exact wire HTTP status and JSON body
 * returned to `HttpAnnotationApi` without altering request/response behavior.
 */
function createSpyFetch() {
  const calls = [];
  const spyFetch = async (input, init) => {
    const response = await fetch(input, init);
    const cloned = response.clone();
    let json = null;
    try {
      json = await cloned.json();
    } catch {
      json = null;
    }
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      status: response.status,
      body: json,
    });
    return response;
  };
  return { spyFetch, calls };
}

async function rawJson(baseUrl, path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body = options.rawBody;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

async function waitForCondition(predicate, timeoutMs = 1500) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `Timed out after ${timeoutMs}ms waiting for expected condition.`);
}

async function runStep(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const elapsedMs = (performance.now() - t0).toFixed(1);
    console.log(`  ✔ ${name} (${elapsedMs}ms)${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    const elapsedMs = (performance.now() - t0).toFixed(1);
    console.error(`  ✘ ${name} (${elapsedMs}ms)`);
    throw error;
  }
}

async function main() {
  const suiteStart = performance.now();
  const externalBaseUrl = process.env.E2E_BASE_URL?.replace(/\/$/, '') || null;

  let server = null;
  let closeServer = null;
  let app = null;
  let baseUrl = externalBaseUrl;
  let adapterB = null;
  let socketBridgeB = null;
  const realtimeErrors = [];

  console.log('========================================================================');
  console.log('🧪 Spriter Full-Stack E2E Smoke & Integration Harness');
  console.log('========================================================================');

  try {
    // ------------------------------------------------------------------------
    // 1. Real HTTP server startup (ephemeral port 0 or E2E_BASE_URL)
    // ------------------------------------------------------------------------
    await runStep('1. Real HTTP server startup & health check', async () => {
      if (!externalBaseUrl) {
        const started = startSpriterHttpServer(0);
        server = started.server;
        closeServer = started.close;
        app = started.app;
        if (!server.listening) {
          await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
          });
        }
        const address = server.address();
        assert.ok(address && typeof address === 'object' && address.port > 0, 'Server must bind an ephemeral port');
        baseUrl = `http://127.0.0.1:${address.port}`;
      }

      const health = await rawJson(baseUrl, '/health');
      assert.equal(health.status, 200);
      assert.equal(health.body?.status, 'ok');
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('x-frame-options'), 'DENY');
      assert.equal(health.headers.get('referrer-policy'), 'no-referrer');

      const cors = await fetch(`${baseUrl}/api/v1/auth/login`, { method: 'OPTIONS' });
      assert.equal(cors.status, 204);
      assert.equal(cors.headers.get('access-control-allow-origin'), '*');

      return externalBaseUrl ? `external ${baseUrl}` : `in-process ${baseUrl}`;
    });

    // ------------------------------------------------------------------------
    // 2. Auth & RBAC ([A3/C5])
    // ------------------------------------------------------------------------
    const apiUserA = new HttpAnnotationApi(baseUrl);
    const spyB = createSpyFetch();
    const apiUserB = new HttpAnnotationApi(baseUrl, spyB.spyFetch);
    let sessionA;
    let sessionB;

    await runStep('2. [A3/C5] Auth & RBAC (401 guard, login via HttpAnnotationApi, /auth/me)', async () => {
      const unauth = await rawJson(baseUrl, '/api/v1/models/model-gltf-01/annotations');
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body?.errorCode, 'UNAUTHORIZED');

      const badBearer = await rawJson(baseUrl, '/api/v1/auth/me', { token: 'invalid.jwt.token' });
      assert.equal(badBearer.status, 401);
      assert.equal(badBearer.body?.errorCode, 'UNAUTHORIZED');

      sessionA = await apiUserA.login({
        email: 'hieu@spriter.local',
        password: 'SpriterUI#2026',
      });
      assert.equal(sessionA.user.role, 'REVIEWER');
      assert.equal('password_hash' in sessionA.user, false);
      apiUserA.setAccessToken(sessionA.accessToken);

      sessionB = await apiUserB.login({
        email: 'lead@spriter.local',
        password: 'SpriterLead#2026',
      });
      assert.equal(sessionB.user.role, 'PROJECT_LEAD');
      assert.equal('password_hash' in sessionB.user, false);
      apiUserB.setAccessToken(sessionB.accessToken);

      const meA = await rawJson(baseUrl, '/api/v1/auth/me', { token: sessionA.accessToken });
      assert.equal(meA.status, 200);
      assert.equal(meA.body?.email, 'hieu@spriter.local');
      assert.equal(meA.body?.role, 'REVIEWER');
      assert.equal('password_hash' in meA.body, false);

      const meB = await rawJson(baseUrl, '/api/v1/auth/me', { token: sessionB.accessToken });
      assert.equal(meB.status, 200);
      assert.equal(meB.body?.email, 'lead@spriter.local');
      assert.equal(meB.body?.role, 'PROJECT_LEAD');
      assert.equal('password_hash' in meB.body, false);

      return 'hieu (REVIEWER) + lead (PROJECT_LEAD) authenticated';
    });

    // ------------------------------------------------------------------------
    // 3. Presigned .glb Upload & 1MB/Binary Guard ([A5/C6])
    // ------------------------------------------------------------------------
    const mockGlbBytes = Uint8Array.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 0x10, 0x20, 0x30, 0x40]);
    const uploadedFileHash = createHash('sha256').update(mockGlbBytes).digest('hex');
    const uploadedFileSize = 4_194_304; // 4 MB realistic .glb
    let uploadedModelId = '';

    await runStep('3. [A5/C6] Presigned .glb upload, confirm READY & 413 binary/1MB guard', async () => {
      // Direct raw model/gltf-binary POST -> 413 PAYLOAD_TOO_LARGE
      const binaryReject = await rawJson(baseUrl, '/api/v1/models/upload-url', {
        method: 'POST',
        token: sessionA.accessToken,
        headers: { 'Content-Type': 'model/gltf-binary' },
        rawBody: mockGlbBytes,
      });
      assert.equal(binaryReject.status, 413);
      assert.equal(binaryReject.body?.errorCode, 'PAYLOAD_TOO_LARGE');

      // Oversized > 1MB JSON body -> 413 PAYLOAD_TOO_LARGE
      const oversizedReject = await rawJson(baseUrl, '/api/v1/models/upload-url', {
        method: 'POST',
        token: sessionA.accessToken,
        headers: { 'Content-Type': 'application/json' },
        rawBody: Buffer.alloc(MAX_API_JSON_BODY_BYTES + 2048, 0x78),
      });
      assert.equal(oversizedReject.status, 413);
      assert.equal(oversizedReject.body?.errorCode, 'PAYLOAD_TOO_LARGE');

      // Request presigned upload URL
      const presigned = await apiUserA.requestUploadUrl({
        fileName: 'gearbox_assembly_e2e.glb',
        fileSize: uploadedFileSize,
        fileHash: uploadedFileHash,
      });
      assert.ok(presigned.modelId);
      assert.ok(presigned.uploadUrl.includes('X-Amz-Signature='));
      assert.equal(presigned.maxApiJsonBodyBytes, MAX_API_JSON_BODY_BYTES);
      uploadedModelId = presigned.modelId;

      // Confirm upload -> READY + downloadUrl
      const confirmed = await apiUserA.confirmUpload(uploadedModelId, {
        fileSize: uploadedFileSize,
        fileHash: uploadedFileHash,
      });
      assert.equal(confirmed.id, uploadedModelId);
      assert.equal(confirmed.status, 'READY');
      assert.ok(confirmed.downloadUrl?.includes('X-Amz-Signature='));

      // Verify GET /api/v1/models/:id
      const fetched = await rawJson(baseUrl, `/api/v1/models/${encodeURIComponent(uploadedModelId)}`, {
        token: sessionA.accessToken,
      });
      assert.equal(fetched.status, 200);
      assert.equal(fetched.body?.status, 'READY');
      assert.equal(fetched.body?.fileHash, uploadedFileHash);
      assert.ok(fetched.body?.downloadUrl?.includes('X-Amz-Signature='));

      return `model=${uploadedModelId} READY`;
    });

    // ------------------------------------------------------------------------
    // 4. 3D Pick -> Create Pin -> Realtime Sync ([A4/A7/B1-B6/C1-C2/C7])
    // ------------------------------------------------------------------------
    const bridgeA = new ThreeViewportBridge();
    const storeA = new AnnotationWorkspaceStore(bridgeA);
    const cameraCallsA = [];
    bridgeA.attachCameraDriver((cameraState, annotationId) => {
      cameraCallsA.push({ cameraState, annotationId });
    });

    const bridgeB = new ThreeViewportBridge();
    const storeB = new AnnotationWorkspaceStore(bridgeB);
    const cameraCallsB = [];
    bridgeB.attachCameraDriver((cameraState, annotationId) => {
      cameraCallsB.push({ cameraState, annotationId });
    });

    let createdAnnotation;
    const pickedPosition = [1.25, 0.75, -0.4];
    const pickedNormal = [0, 1, 0];
    const pickedCamera = { position: [3.5, 2.2, 4.0], target: [1.25, 0.75, -0.4] };

    await runStep('4. [A4/A7/B1-B6/C1-C2/C7] 3D Pick -> HTTP 201 Create -> Realtime Sync (no camera reset)', async () => {
      if (app) {
        socketBridgeB = createGatewaySocketBridge(
          app.realtimeGateway,
          'sock-user-b-e2e',
          sessionB.accessToken,
        );
        adapterB = new SocketRealtimeAdapter(
          socketBridgeB.socket,
          uploadedModelId,
          storeB,
          apiUserB,
          (err) => realtimeErrors.push(err),
        );
        adapterB.start();
        const joinAck = await socketBridgeB.joinedPromise;
        assert.equal(joinAck.ok, true, `room:join failed: ${joinAck.errorCode}`);
        assert.equal(joinAck.room, `model:${uploadedModelId}`);
        await adapterB.catchUp();
      }

      // Placement guard: pick outside placement mode must be ignored
      const ignoredPick = bridgeA.emitSurfacePick({
        position: pickedPosition,
        normal: pickedNormal,
        cameraState: pickedCamera,
        meshName: 'Gearbox_Housing_Top',
      });
      assert.equal(ignoredPick, false);
      assert.equal(storeA.getPendingPick(), null);

      // Enable placement mode and emit valid SurfacePick
      bridgeA.setPlacementMode(true);
      assert.equal(bridgeA.getSnapshot().placementMode, true);

      const delivered = bridgeA.emitSurfacePick({
        position: pickedPosition,
        normal: pickedNormal,
        cameraState: pickedCamera,
        meshName: 'Gearbox_Housing_Top',
      });
      assert.equal(delivered, true);
      assert.equal(bridgeA.getSnapshot().placementMode, false, 'Store must disable placementMode after pick');

      const pendingPick = storeA.getPendingPick();
      assert.ok(pendingPick, 'Store must capture pendingPick from ThreeViewportBridge');
      assert.deepEqual(pendingPick.position, pickedPosition);

      // Create annotation over real HTTP (201, v1, OPEN)
      createdAnnotation = await apiUserA.createAnnotation(uploadedModelId, {
        position: pendingPick.position,
        normal: pendingPick.normal,
        cameraState: pendingPick.cameraState,
        meshName: pendingPick.meshName,
        initialComment: 'Clearance gap on gearbox housing top flange exceeds 1.5mm tolerance.',
      });
      assert.equal(createdAnnotation.version, 1);
      assert.equal(createdAnnotation.status, 'OPEN');
      assert.equal(createdAnnotation.authorId, sessionA.user.id);
      assert.equal(createdAnnotation.comments.length, 1);

      storeA.upsertSnapshot(createdAnnotation);
      storeA.clearPendingPick();
      assert.equal(bridgeA.getSnapshot().pins.length, 1);
      assert.equal(bridgeA.getSnapshot().pins[0]?.id, createdAnnotation.id);

      // Sidebar selection focuses User A's camera; 3D pin click does NOT move camera
      storeA.selectAnnotation(createdAnnotation.id, true);
      assert.equal(cameraCallsA.length, 1);
      assert.equal(cameraCallsA[0]?.annotationId, createdAnnotation.id);
      bridgeA.emitPinClick(createdAnnotation.id);
      assert.equal(cameraCallsA.length, 1, 'Pin click on 3D canvas must not trigger focusCamera');

      // Verify User B receives `annotation:created` and renders 1 pin WITHOUT moving User B's camera
      if (app) {
        await waitForCondition(() => bridgeB.getSnapshot().pins.length === 1);
        assert.ok(
          socketBridgeB.receivedEvents.some(
            (evt) => evt.type === 'annotation:created' && evt.annotation.id === createdAnnotation.id,
          ),
          'User B must receive annotation:created via SocketRealtimeGateway',
        );
      } else {
        const listForB = await apiUserB.listAnnotations(uploadedModelId);
        for (const item of listForB.items) storeB.upsertSnapshot(item);
      }

      assert.equal(storeB.getAnnotations().length, 1);
      assert.equal(bridgeB.getSnapshot().pins.length, 1);
      assert.equal(bridgeB.getSnapshot().pins[0]?.id, createdAnnotation.id);
      assert.equal(bridgeB.getSnapshot().pins[0]?.status, 'OPEN');
      assert.equal(cameraCallsB.length, 0, 'Realtime pin sync must NEVER call User B camera driver');

      return `pin=${createdAnnotation.id} v1 synced to User B (cameraCallsB=0)`;
    });

    // ------------------------------------------------------------------------
    // 5. Concurrent Multi-User 409 Conflict & Retry ([A2/A4/C3/C8])
    // ------------------------------------------------------------------------
    await runStep('5. [A2/A4/C3/C8] Concurrent 409 Conflict preservation & retry -> v3 RESOLVED', async () => {
      const userBStaleV1 = storeB.getAnnotations().find((item) => item.id === createdAnnotation.id);
      assert.ok(userBStaleV1);
      assert.equal(userBStaleV1.version, 1);

      // User B opens thread panel while holding stale v1
      const controllerB = new AnnotationThreadPanelController(
        userBStaleV1,
        apiUserB,
        { onAnnotationUpdated: () => {} },
      );

      // User A adds a valid comment (>= 10 chars) over real HTTP -> v2
      const v2Snapshot = await apiUserA.addComment(createdAnnotation.id, {
        content: 'Confirmed flange offset with CAD team; tolerance updated to 0.5mm.',
      });
      assert.equal(v2Snapshot.version, 2);
      assert.equal(v2Snapshot.comments.length, 2);
      storeA.upsertSnapshot(v2Snapshot);

      // User B attempts to transition to RESOLVED using stale v1 -> real HTTP 409 CONCURRENCY_CONFLICT
      const callsBeforeConflict = spyB.calls.length;
      await assert.rejects(
        () => controllerB.updateStatus('RESOLVED'),
        /CONCURRENCY_CONFLICT:v2/,
      );

      const conflictWireCall = spyB.calls
        .slice(callsBeforeConflict)
        .find((call) => call.method === 'PATCH');
      assert.equal(conflictWireCall?.status, 409);
      assert.equal(conflictWireCall?.body?.errorCode, 'CONCURRENCY_CONFLICT');
      assert.equal(conflictWireCall?.body?.currentVersion, 2);
      assert.equal(conflictWireCall?.body?.serverSnapshot?.version, 2);

      // Controller preserves conflictSnapshot (v2) and pending status intent ('RESOLVED')
      assert.equal(controllerB.getConflictState()?.version, 2);
      assert.equal(controllerB.getConflictState()?.comments.length, 2);
      assert.equal(controllerB.getPendingStatusAttempt(), 'RESOLVED');

      // Retry pending status on latest version (v2 -> v3) over real HTTP -> 200 OK
      const callsBeforeRetry = spyB.calls.length;
      await controllerB.retryPendingStatusOnLatestVersion();

      const retryWireCall = spyB.calls
        .slice(callsBeforeRetry)
        .find((call) => call.method === 'PATCH');
      assert.equal(retryWireCall?.status, 200);
      assert.equal(controllerB.getSnapshot().version, 3);
      assert.equal(controllerB.getSnapshot().status, 'RESOLVED');
      assert.equal(controllerB.getConflictState(), null);
      assert.equal(controllerB.getPendingStatusAttempt(), null);

      storeA.upsertSnapshot(controllerB.getSnapshot());
      if (app) {
        await waitForCondition(
          () => bridgeB.getSnapshot().pins.find((p) => p.id === createdAnnotation.id)?.status === 'RESOLVED',
        );
      } else {
        storeB.upsertSnapshot(controllerB.getSnapshot());
      }
      assert.equal(cameraCallsB.length, 0, 'Realtime status update must still not move User B camera');

      return '409(v1 vs v2) -> retry 200(v3 RESOLVED)';
    });

    // ------------------------------------------------------------------------
    // 6. Server Spatial Lock ([A2]) & Viewport Drag Lock ([B7])
    // ------------------------------------------------------------------------
    await runStep('6. [A2/B7] Server Spatial Lock (422) & Viewport evaluatePinDrag lock', async () => {
      const serverSpatialAttempt = await apiUserA.patchAnnotation(createdAnnotation.id, {
        expectedVersion: 3,
        position: [9.9, 9.9, 9.9],
      });
      assert.equal(serverSpatialAttempt.ok, false);
      if (!serverSpatialAttempt.ok) {
        assert.equal(serverSpatialAttempt.statusCode, 422);
        assert.equal(serverSpatialAttempt.errorCode, 'SPATIAL_LOCKED_WHEN_RESOLVED');
      }

      const resolvedPin = bridgeB.getSnapshot().pins.find((p) => p.id === createdAnnotation.id);
      assert.ok(resolvedPin);
      assert.equal(resolvedPin.status, 'RESOLVED');

      const dragDecision = evaluatePinDrag(resolvedPin, {
        position: [9.9, 9.9, 9.9],
        normal: [0, 1, 0],
      });
      assert.equal(dragDecision.allowed, false);
      assert.equal(dragDecision.reasonCode, 'SPATIAL_LOCKED_WHEN_RESOLVED');
      assert.equal(dragDecision.cursor, 'not-allowed');
      assert.deepEqual(dragDecision.position, pickedPosition);

      return 'HTTP 422 + viewport drag blocked with SPATIAL_LOCKED_WHEN_RESOLVED';
    });

    // ------------------------------------------------------------------------
    // 7. Export / Import JSON v1 ([A6/C4])
    // ------------------------------------------------------------------------
    let currentVersionAfterImport = 3;

    await runStep('7. [A6/C4] Export/Import JSON v1 (409 hash mismatch, 422 rollback, monotonic version)', async () => {
      // Canonical contract path: GET /api/v1/models/:id/export
      const exportedContractRes = await rawJson(
        baseUrl,
        `/api/v1/models/${encodeURIComponent(uploadedModelId)}/export`,
        { token: sessionA.accessToken },
      );
      assert.equal(exportedContractRes.status, 200);
      const exportPayload = exportedContractRes.body;
      assert.equal(exportPayload.schemaVersion, '1.0');
      assert.equal(exportPayload.modelMeta.fileHash, uploadedFileHash);
      assert.equal(exportPayload.annotations.length, 1);
      assert.equal(exportPayload.annotations[0].id, createdAnnotation.id);
      assert.equal(exportPayload.annotations[0].version, 3);

      // Adapter path: HttpAnnotationApi.exportAnnotations()
      const exportedViaAdapter = await apiUserA.exportAnnotations(uploadedModelId);
      assert.equal(exportedViaAdapter.modelMeta.fileHash, uploadedFileHash);
      assert.equal(exportedViaAdapter.annotations.length, 1);

      // 1) Mismatched fileHash in STRICT mode -> 409 IMPORT_MODEL_HASH_MISMATCH
      const wrongHashPayload = {
        ...structuredClone(exportPayload),
        modelMeta: { ...exportPayload.modelMeta, fileHash: '0'.repeat(64) },
      };
      const hashMismatchRes = await rawJson(
        baseUrl,
        `/api/v1/models/${encodeURIComponent(uploadedModelId)}/import`,
        {
          method: 'POST',
          token: sessionA.accessToken,
          json: { mode: 'STRICT', payload: wrongHashPayload },
        },
      );
      assert.equal(hashMismatchRes.status, 409);
      assert.equal(hashMismatchRes.body?.errorCode, 'IMPORT_MODEL_HASH_MISMATCH');
      assert.equal(hashMismatchRes.body?.expectedFileHash, uploadedFileHash);
      assert.equal(hashMismatchRes.body?.actualFileHash, '0'.repeat(64));

      // 2) Invalid RESOLVED item (short comment) + valid item -> 422 IMPORT_VALIDATION_FAILED + full rollback
      const invalidImportPayload = {
        ...structuredClone(exportPayload),
        annotations: [
          {
            id: 'ann-rollback-canary',
            modelId: uploadedModelId,
            authorId: sessionA.user.id,
            status: 'OPEN',
            version: 1,
            position: [0.2, 0.3, 0.4],
            normal: [0, 1, 0],
            cameraState: pickedCamera,
            comments: [
              {
                id: 'cmt-canary',
                authorId: sessionA.user.id,
                content: 'Valid open pin that must be rolled back with the batch.',
                createdAt: new Date().toISOString(),
              },
            ],
            updatedAt: new Date().toISOString(),
          },
          {
            id: 'ann-invalid-short-comment',
            modelId: uploadedModelId,
            authorId: sessionA.user.id,
            status: 'RESOLVED',
            version: 1,
            position: [0.5, 0.5, 0.5],
            normal: [0, 1, 0],
            cameraState: pickedCamera,
            comments: [
              {
                id: 'cmt-short',
                authorId: sessionA.user.id,
                content: 'ok',
                createdAt: new Date().toISOString(),
              },
            ],
            updatedAt: new Date().toISOString(),
          },
        ],
      };
      const invalidImportRes = await rawJson(
        baseUrl,
        `/api/v1/models/${encodeURIComponent(uploadedModelId)}/import`,
        {
          method: 'POST',
          token: sessionA.accessToken,
          json: { mode: 'STRICT', payload: invalidImportPayload },
        },
      );
      assert.equal(invalidImportRes.status, 422);
      assert.equal(invalidImportRes.body?.errorCode, 'IMPORT_VALIDATION_FAILED');
      assert.equal(invalidImportRes.body?.itemErrors?.length, 1);
      assert.equal(invalidImportRes.body?.itemErrors?.[0]?.index, 1);
      assert.equal(invalidImportRes.body?.itemErrors?.[0]?.reasonCode, 'MISSING_RESOLUTION_COMMENT');

      // Verify rollback: canary was NOT written and original pin remains at v3
      const afterRollback = await apiUserA.listAnnotations(uploadedModelId);
      assert.equal(afterRollback.totalCount, 1);
      assert.equal(afterRollback.items[0]?.id, createdAnnotation.id);
      assert.equal(afterRollback.items[0]?.version, 3);

      // 3) Valid FORCE_HASH_MISMATCH import with stale exported version (1) keeps versions monotonic (3 -> 4)
      const validForcePayload = {
        ...structuredClone(wrongHashPayload),
        annotations: [
          {
            ...structuredClone(exportPayload.annotations[0]),
            version: 1, // Deliberately stale version in file; server must increment existing v3 -> v4
          },
          {
            id: `ann-imported-e2e-${Date.now()}`,
            modelId: uploadedModelId,
            authorId: sessionA.user.id,
            status: 'OPEN',
            version: 2,
            position: [-0.5, 0.9, 0.2],
            normal: [0, 0, 1],
            cameraState: pickedCamera,
            comments: [
              {
                id: 'cmt-imp-1',
                authorId: sessionA.user.id,
                content: 'Imported checklist item for housing bolt torque check.',
                createdAt: new Date().toISOString(),
              },
            ],
            updatedAt: new Date().toISOString(),
          },
        ],
      };
      const imported = await apiUserA.importAnnotations(uploadedModelId, {
        mode: 'FORCE_HASH_MISMATCH',
        payload: validForcePayload,
      });
      assert.equal(imported.importedCount, 2);

      const importedExisting = imported.annotations.find((a) => a.id === createdAnnotation.id);
      assert.ok(importedExisting);
      assert.equal(importedExisting.version, 4, 'Existing annotation version must advance monotonically (v3 -> v4)');
      assert.equal(importedExisting.status, 'RESOLVED');
      currentVersionAfterImport = importedExisting.version;

      return '409 hash, 422 rollback, FORCE_HASH_MISMATCH monotonic v3 -> v4';
    });

    // ------------------------------------------------------------------------
    // 8. RBAC Archive/Delete Gate ([A3])
    // ------------------------------------------------------------------------
    await runStep('8. [A3] RBAC Archive/Delete gate (403 non-author, 200 lead archive, 422 immutable)', async () => {
      const apiHuy = new HttpAnnotationApi(baseUrl);
      const huySession = await apiHuy.login({
        email: 'huy@spriter.local',
        password: 'Spriter3D#2026',
      });
      assert.equal(huySession.user.role, 'REVIEWER');
      apiHuy.setAccessToken(huySession.accessToken);

      // Non-author REVIEWER attempting ARCHIVED -> 403 FORBIDDEN_OPERATION
      await assert.rejects(
        () =>
          apiHuy.patchAnnotation(createdAnnotation.id, {
            expectedVersion: currentVersionAfterImport,
            status: 'ARCHIVED',
          }),
        (err) =>
          err instanceof ApiClientError &&
          err.statusCode === 403 &&
          err.detail.errorCode === 'FORBIDDEN_OPERATION',
      );

      // Non-author REVIEWER attempting DELETE -> 403 FORBIDDEN_OPERATION
      const deleteForbidden = await rawJson(
        baseUrl,
        `/api/v1/annotations/${encodeURIComponent(createdAnnotation.id)}`,
        {
          method: 'DELETE',
          token: huySession.accessToken,
        },
      );
      assert.equal(deleteForbidden.status, 403);
      assert.equal(deleteForbidden.body?.errorCode, 'FORBIDDEN_OPERATION');

      // PROJECT_LEAD archives the annotation -> 200 OK, ARCHIVED, v5
      const archiveResult = await apiUserB.patchAnnotation(createdAnnotation.id, {
        expectedVersion: currentVersionAfterImport,
        status: 'ARCHIVED',
      });
      assert.equal(archiveResult.ok, true);
      if (archiveResult.ok) {
        assert.equal(archiveResult.data.status, 'ARCHIVED');
        assert.equal(archiveResult.data.version, currentVersionAfterImport + 1);
      }
      const archivedVersion = currentVersionAfterImport + 1;

      // Further comment on ARCHIVED -> 422 ANNOTATION_ARCHIVED_IMMUTABLE
      await assert.rejects(
        () =>
          apiUserA.addComment(createdAnnotation.id, {
            content: 'Attempting to comment after archive must fail.',
          }),
        (err) =>
          err instanceof ApiClientError &&
          err.statusCode === 422 &&
          err.detail.errorCode === 'ANNOTATION_ARCHIVED_IMMUTABLE',
      );

      // Further patch on ARCHIVED -> 422 ANNOTATION_ARCHIVED_IMMUTABLE
      const patchAfterArchive = await apiUserB.patchAnnotation(createdAnnotation.id, {
        expectedVersion: archivedVersion,
        status: 'IN_PROGRESS',
      });
      assert.equal(patchAfterArchive.ok, false);
      if (!patchAfterArchive.ok) {
        assert.equal(patchAfterArchive.statusCode, 422);
        assert.equal(patchAfterArchive.errorCode, 'ANNOTATION_ARCHIVED_IMMUTABLE');
      }

      return `huy blocked (403), lead archived (v${archivedVersion}), post-archive mutations blocked (422)`;
    });

    // ------------------------------------------------------------------------
    // 9. Operational Telemetry ([A9/A10] — Protected PROJECT_LEAD Route)
    // ------------------------------------------------------------------------
    await runStep('9. [A9/A10] Operational telemetry (/api/v1/metrics — 401/403/200 RBAC)', async () => {
      const unauthMetrics = await rawJson(baseUrl, '/api/v1/metrics');
      assert.equal(unauthMetrics.status, 401);

      const reviewerMetrics = await rawJson(baseUrl, '/api/v1/metrics', {
        token: sessionA.accessToken,
      });
      assert.equal(reviewerMetrics.status, 403);

      const metricsRes = await rawJson(baseUrl, '/api/v1/metrics', {
        token: sessionB.accessToken,
      });
      assert.equal(metricsRes.status, 200);
      const metrics = metricsRes.body;

      assert.equal(metrics.windowDays, 7);
      assert.ok(metrics.conflictCount >= 1, `Expected conflictCount >= 1, got ${metrics.conflictCount}`);
      assert.ok(
        metrics.invariantViolationCount >= 1,
        `Expected invariantViolationCount >= 1, got ${metrics.invariantViolationCount}`,
      );
      assert.equal(
        metrics.totalPatchAttempts,
        metrics.updatedCount + metrics.conflictCount + metrics.invariantViolationCount,
      );
      assert.equal(typeof metrics.conflictRatePercent, 'number');
      assert.ok(Number.isFinite(metrics.conflictRatePercent) && metrics.conflictRatePercent > 0);
      assert.equal(metrics.adr001Threshold, 0.08);
      assert.equal(typeof metrics.adr001ReviewTriggered, 'boolean');

      return `window=${metrics.windowDays}d, conflicts=${metrics.conflictCount}, violations=${metrics.invariantViolationCount}, rate=${metrics.conflictRatePercent}%`;
    });

    // ------------------------------------------------------------------------
    // 10. Offline Delete + Missed Comments Reconnect Sync ([A7/C7] over live Socket.io TCP)
    // ------------------------------------------------------------------------
    await runStep('10. [A7/C7] Live Socket.io offline delete + missed comments reconnect sync', async () => {
      const bridgeReconnectB = new ThreeViewportBridge();
      const storeReconnectB = new AnnotationWorkspaceStore(bridgeReconnectB);
      const apiReconnectB = new HttpAnnotationApi(baseUrl);
      apiReconnectB.setAccessToken(sessionA.accessToken);

      const liveSocketB = createLiveSocketClient(baseUrl, {
        auth: { token: sessionA.accessToken },
        reconnection: false,
        transports: ['websocket'],
      });

      const liveAdapterB = new SocketRealtimeAdapter(
        liveSocketB,
        'model-gltf-01',
        storeReconnectB,
        apiReconnectB,
        (err) => realtimeErrors.push(err),
      );

      try {
        await new Promise((resolve, reject) => {
          liveSocketB.once('connect', resolve);
          liveSocketB.once('connect_error', reject);
        });
        liveAdapterB.start();

        // Session A (PROJECT_LEAD via apiUserB) creates 2 pins on model-gltf-01 while Session B is online
        const pinDeletedOffline = await apiUserB.createAnnotation('model-gltf-01', {
          position: [1.1, 0.4, -0.2],
          normal: [0, 1, 0],
          cameraState: { position: [3, 2, 4], target: [1.1, 0.4, -0.2] },
          meshName: 'OfflineDeleteMesh',
          initialComment: 'This pin will be deleted while Session B is offline.',
        });
        const pinKeptOffline = await apiUserB.createAnnotation('model-gltf-01', {
          position: [1.5, 0.6, -0.1],
          normal: [0, 1, 0],
          cameraState: { position: [3, 2, 4], target: [1.5, 0.6, -0.1] },
          meshName: 'OfflineCommentsMesh',
          initialComment: 'This pin will receive two missed comments while Session B is offline.',
        });

        await waitForCondition(
          () =>
            storeReconnectB.getAnnotations().some((a) => a.id === pinDeletedOffline.id) &&
            storeReconnectB.getAnnotations().some((a) => a.id === pinKeptOffline.id),
        );
        assert.equal(
          bridgeReconnectB.getSnapshot().pins.some((p) => p.id === pinDeletedOffline.id),
          true,
        );

        // Session B goes offline
        liveSocketB.disconnect();

        // Session A deletes `pinDeletedOffline` and posts 2 comments on `pinKeptOffline`
        const delOfflineRes = await rawJson(
          baseUrl,
          `/api/v1/annotations/${pinDeletedOffline.id}`,
          {
            method: 'DELETE',
            token: sessionB.accessToken,
          },
        );
        assert.equal(delOfflineRes.status, 200);

        await apiUserB.addComment(pinKeptOffline.id, {
          content: 'First comment added while Session B was disconnected.',
        });
        await apiUserB.addComment(pinKeptOffline.id, {
          content: 'Second comment added while Session B was disconnected.',
        });

        // Session B comes back online
        liveSocketB.connect();

        // Session B must automatically remove `pinDeletedOffline` AND receive both missed comments on `pinKeptOffline`
        await waitForCondition(() => {
          const all = storeReconnectB.getAnnotations();
          const hasDeleted = all.some((a) => a.id === pinDeletedOffline.id);
          const kept = all.find((a) => a.id === pinKeptOffline.id);
          return !hasDeleted && kept?.version === 3 && kept.comments.length === 3;
        }, 3000);

        assert.equal(
          storeReconnectB.getAnnotations().some((a) => a.id === pinDeletedOffline.id),
          false,
        );
        assert.equal(
          bridgeReconnectB.getSnapshot().pins.some((p) => p.id === pinDeletedOffline.id),
          false,
        );

        return `deleted pin removed from store+bridge & 2 missed comments synced (v3)`;
      } finally {
        liveAdapterB.stop();
        liveSocketB.disconnect();
      }
    });

    // Ensure no async SocketRealtimeAdapter errors occurred during the run
    if (adapterB) {
      await adapterB.catchUp();
    }
    assert.equal(
      realtimeErrors.length,
      0,
      `Unexpected SocketRealtimeAdapter errors: ${realtimeErrors.map((e) => String(e)).join('; ')}`,
    );

    const totalMs = (performance.now() - suiteStart).toFixed(1);
    console.log('========================================================================');
    console.log(`✅ ALL 10 FULL-STACK E2E SCENARIOS PASSED in ${totalMs} ms`);
    console.log('========================================================================');
  } finally {
    if (adapterB) {
      adapterB.stop();
    }
    if (socketBridgeB) {
      socketBridgeB.leave();
    }
    if (closeServer) {
      await closeServer();
    }
    if (server && server.listening) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

main().catch((error) => {
  console.error('\n❌ Full-Stack E2E Smoke Harness FAILED:');
  console.error(error);
  process.exit(1);
});
