import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot, ModelSummaryDto } from '@spriter/shared';
import { createModelDownloadFetch } from '../src/adapters/model-download.ts';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import {
  LiveModelSessionController,
  type ModelUrlResolverPort,
} from '../src/app/live-model-session.ts';
import { FakeViewportBridge } from '../src/viewport/FakeViewportBridge.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeModel(overrides: Partial<ModelSummaryDto> = {}): ModelSummaryDto {
  return {
    id: 'model-gltf-01',
    name: 'turbine_housing_v1.glb',
    storageKey: 'models/turbine_housing_v1.glb',
    fileSize: 1_024_000,
    fileHash: 'a'.repeat(64),
    status: 'READY',
    uploadedBy: 'user-lead-1',
    downloadUrl: 'https://minio.local/models/turbine_housing_v1.glb?X-Amz-Signature=initial',
    createdAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function makeAnnotation(
  overrides: Partial<AnnotationDomainSnapshot> = {},
): AnnotationDomainSnapshot {
  return {
    id: 'ann-drag-1',
    modelId: 'model-gltf-01',
    authorId: 'user-1',
    authorName: 'Hoàng Đức Huy',
    status: 'OPEN',
    version: 3,
    position: [1.5, 2.0, -0.5],
    normal: [0, 1, 0],
    cameraState: {
      position: [4, 4, 4],
      target: [1.5, 2.0, -0.5],
    },
    comments: [
      {
        id: 'cmt-1',
        authorId: 'user-1',
        content: 'Adjusted seam clearance along outer rim.',
        createdAt: '2026-12-20T01:00:00.000Z',
      },
    ],
    updatedAt: '2026-12-20T01:00:00.000Z',
    ...overrides,
  };
}

describe('@spriter/web — LiveModelSessionController (Track 3B: Live 3D Lifecycle, P0-2, UI-03, UI-12)', () => {
  it('1. Live loadModel() fetches downloadUrl & updates modelName/modelUrl; demo mode and missing resolver fall back safely', async () => {
    const requestedIds: string[] = [];

    class InstanceBoundResolver implements ModelUrlResolverPort {
      private readonly baseUrl = 'https://s3.spriter.local';

      async getModel(modelId: string): Promise<ModelSummaryDto> {
        requestedIds.push(modelId);
        if (modelId === 'model-no-download') {
          return makeModel({
            id: modelId,
            name: 'fallback_only.glb',
            downloadUrl: undefined,
          });
        }
        if (modelId === 'model-404') {
          throw new Error('Model not found (404)');
        }
        return makeModel({
          id: modelId,
          name: 'rotor_assembly_v2.glb',
          downloadUrl: `${this.baseUrl}/${modelId}.glb?sig=fresh1`,
        });
      }
    }

    const liveController = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-gltf-01',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: new InstanceBoundResolver(),
    });

    assert.equal(liveController.getSnapshot().activeModelId, 'model-gltf-01');
    assert.equal(liveController.getSnapshot().modelUrl, '', 'no demo model before the first live load');
    assert.equal(liveController.getSnapshot().urlError, null);

    await liveController.loadModel('model-rotor-2');
    assert.deepEqual(requestedIds, ['model-rotor-2']);
    assert.equal(liveController.getSnapshot().activeModelId, 'model-rotor-2');
    assert.equal(liveController.getSnapshot().modelName, 'rotor_assembly_v2.glb');
    assert.equal(
      liveController.getSnapshot().modelUrl,
      'https://s3.spriter.local/model-rotor-2.glb?sig=fresh1',
    );
    assert.equal(liveController.getSnapshot().isRefreshingUrl, false);
    assert.equal(liveController.getSnapshot().urlError, null);

    // Failed load preserves last-safe activeModelId/modelName/modelUrl and surfaces user-friendly urlError
    await liveController.loadModel('model-404');
    assert.equal(liveController.getSnapshot().activeModelId, 'model-rotor-2');
    assert.equal(liveController.getSnapshot().modelName, 'rotor_assembly_v2.glb');
    assert.equal(
      liveController.getSnapshot().modelUrl,
      'https://s3.spriter.local/model-rotor-2.glb?sig=fresh1',
    );
    assert.equal(liveController.getSnapshot().isRefreshingUrl, false);
    assert.match(liveController.getSnapshot().urlError ?? '', /Model not found \(404\)/);

    // Missing downloadUrl in DTO falls back to fallbackModelUrl and clears previous urlError
    await liveController.loadModel('model-no-download');
    assert.equal(liveController.getSnapshot().activeModelId, 'model-no-download');
    assert.equal(liveController.getSnapshot().modelName, 'fallback_only.glb');
    assert.equal(liveController.getSnapshot().modelUrl, '/assets/demo-model.glb');
    assert.equal(liveController.getSnapshot().urlError, null);

    // Demo mode never calls resolver.getModel, uses fallbackModelUrl, and never carries stale modelName
    let demoResolverCalls = 0;
    const demoController = new LiveModelSessionController({
      mode: 'demo',
      initialModelId: 'model-gltf-01',
      initialModelName: 'turbine_housing_v1.glb',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        async getModel(id: string) {
          demoResolverCalls += 1;
          return makeModel({ id });
        },
      },
    });

    // Simulate an uploaded model setting a custom modelName in demo mode
    demoController.handleModelUploaded(
      makeModel({
        id: 'model-uploaded-demo',
        name: 'uploaded_bracket_v9.glb',
        downloadUrl: undefined,
      }),
    );
    assert.equal(demoController.getSnapshot().modelName, 'uploaded_bracket_v9.glb');

    // Switching to another model ID resets modelName to normalizedId (not the old uploaded filename)
    await demoController.loadModel('model-2');
    assert.equal(demoResolverCalls, 0);
    assert.equal(demoController.getSnapshot().activeModelId, 'model-2');
    assert.equal(demoController.getSnapshot().modelName, 'model-2');
    assert.equal(demoController.getSnapshot().modelUrl, '/assets/demo-model.glb');
    assert.equal(demoController.getSnapshot().urlError, null);

    // Explicit fallbackName is applied cleanly when provided
    await demoController.loadModel('model-3', '  pump_housing_rev3.glb  ');
    assert.equal(demoController.getSnapshot().activeModelId, 'model-3');
    assert.equal(demoController.getSnapshot().modelName, 'pump_housing_rev3.glb');

    // Switching back to the initial default model ID restores defaultModelName when fallbackName is omitted
    await demoController.loadModel('model-gltf-01');
    assert.equal(demoController.getSnapshot().activeModelId, 'model-gltf-01');
    assert.equal(demoController.getSnapshot().modelName, 'turbine_housing_v1.glb');
  });

  it('2. Out-of-order async loadModel() calls are race-safe (newer load or upload wins; stale resolve/reject ignored)', async () => {
    const deferredA = createDeferred<ModelSummaryDto>();
    const deferredB = createDeferred<ModelSummaryDto>();
    const deferredC = createDeferred<ModelSummaryDto>();

    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-init',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        getModel(modelId: string) {
          if (modelId === 'model-A') return deferredA.promise;
          if (modelId === 'model-B') return deferredB.promise;
          return deferredC.promise;
        },
      },
    });

    const loadA = controller.loadModel('model-A');
    const loadB = controller.loadModel('model-B');

    // B resolves before A
    deferredB.resolve(
      makeModel({
        id: 'model-B',
        name: 'model_b.glb',
        downloadUrl: 'https://s3.local/model_b.glb?sig=b',
      }),
    );
    await loadB;

    assert.equal(controller.getSnapshot().activeModelId, 'model-B');
    assert.equal(controller.getSnapshot().modelName, 'model_b.glb');
    assert.equal(controller.getSnapshot().modelUrl, 'https://s3.local/model_b.glb?sig=b');
    assert.equal(controller.getSnapshot().isRefreshingUrl, false);

    // Track notifications to ensure stale A resolution triggers 0 state changes
    let staleNotifications = 0;
    const unsubscribe = controller.subscribe(() => {
      staleNotifications += 1;
    });

    deferredA.resolve(
      makeModel({
        id: 'model-A',
        name: 'model_a_stale.glb',
        downloadUrl: 'https://s3.local/model_a_stale.glb?sig=a',
      }),
    );
    await loadA;

    assert.equal(staleNotifications, 0);
    assert.equal(controller.getSnapshot().activeModelId, 'model-B');
    assert.equal(controller.getSnapshot().modelName, 'model_b.glb');
    assert.equal(controller.getSnapshot().modelUrl, 'https://s3.local/model_b.glb?sig=b');

    // Stale rejection after a newer upload must also be ignored
    const loadC = controller.loadModel('model-C');
    controller.handleModelUploaded(
      makeModel({
        id: 'model-uploaded',
        name: 'uploaded_override.glb',
        downloadUrl: 'https://s3.local/uploaded_override.glb?sig=u',
      }),
    );

    deferredC.reject(new Error('network timeout on stale C'));
    await loadC;

    assert.equal(controller.getSnapshot().activeModelId, 'model-uploaded');
    assert.equal(controller.getSnapshot().modelName, 'uploaded_override.glb');
    assert.equal(controller.getSnapshot().modelUrl, 'https://s3.local/uploaded_override.glb?sig=u');
    assert.equal(controller.getSnapshot().urlError, null);
    assert.equal(controller.getSnapshot().isRefreshingUrl, false);
    unsubscribe();
  });

  it('3. handleModelUploaded() immediately switches model metadata/URL (UI-03) and revokes owned blob URLs on replacement & dispose()', () => {
    const revokedUrls: string[] = [];
    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-gltf-01',
      fallbackModelUrl: '/assets/demo-model.glb',
      revokeObjectUrl: (url) => {
        revokedUrls.push(url);
      },
    });

    // 1) Upload with server downloadUrl switches immediately
    controller.handleModelUploaded(
      makeModel({
        id: 'model-live-upload',
        name: 'chassis_rev3.glb',
        downloadUrl: 'https://minio.local/chassis_rev3.glb?sig=1',
      }),
    );
    assert.equal(controller.getSnapshot().activeModelId, 'model-live-upload');
    assert.equal(controller.getSnapshot().modelName, 'chassis_rev3.glb');
    assert.equal(controller.getSnapshot().modelUrl, 'https://minio.local/chassis_rev3.glb?sig=1');
    assert.deepEqual(revokedUrls, []);

    // 2) Upload without downloadUrl adopts local blob URL
    controller.handleModelUploaded(
      makeModel({
        id: 'model-local-1',
        name: 'local_preview_1.glb',
        downloadUrl: undefined,
      }),
      'blob:https://app.spriter.local/preview-1',
    );
    assert.equal(controller.getSnapshot().activeModelId, 'model-local-1');
    assert.equal(controller.getSnapshot().modelName, 'local_preview_1.glb');
    assert.equal(controller.getSnapshot().modelUrl, 'blob:https://app.spriter.local/preview-1');
    assert.deepEqual(revokedUrls, []);

    // 3) Next local upload revokes previous blob URL
    controller.handleModelUploaded(
      makeModel({
        id: 'model-local-2',
        name: 'local_preview_2.glb',
        downloadUrl: undefined,
      }),
      'blob:https://app.spriter.local/preview-2',
    );
    assert.equal(controller.getSnapshot().activeModelId, 'model-local-2');
    assert.equal(controller.getSnapshot().modelUrl, 'blob:https://app.spriter.local/preview-2');
    assert.deepEqual(revokedUrls, ['blob:https://app.spriter.local/preview-1']);

    // 4) Upload without downloadUrl or localObjectUrl falls back to fallbackModelUrl and revokes previous blob
    controller.handleModelUploaded(
      makeModel({
        id: 'model-fallback',
        name: 'fallback_model.glb',
        downloadUrl: undefined,
      }),
    );
    assert.equal(controller.getSnapshot().modelUrl, '/assets/demo-model.glb');
    assert.deepEqual(revokedUrls, [
      'blob:https://app.spriter.local/preview-1',
      'blob:https://app.spriter.local/preview-2',
    ]);

    // 5) Upload with BOTH downloadUrl and a distinct blob: localObjectUrl immediately revokes the unused blob URL
    controller.handleModelUploaded(
      makeModel({
        id: 'model-both-urls',
        name: 'server_wins.glb',
        downloadUrl: 'https://minio.local/server_wins.glb?sig=2',
      }),
      'blob:https://app.spriter.local/unused-superseded-preview',
    );
    assert.equal(controller.getSnapshot().activeModelId, 'model-both-urls');
    assert.equal(controller.getSnapshot().modelUrl, 'https://minio.local/server_wins.glb?sig=2');
    assert.deepEqual(revokedUrls, [
      'blob:https://app.spriter.local/preview-1',
      'blob:https://app.spriter.local/preview-2',
      'blob:https://app.spriter.local/unused-superseded-preview',
    ]);

    // Non-blob localObjectUrl is not passed to revokeObjectUrl when downloadUrl takes precedence
    controller.handleModelUploaded(
      makeModel({
        id: 'model-both-nonblob',
        name: 'server_wins_2.glb',
        downloadUrl: 'https://minio.local/server_wins_2.glb?sig=3',
      }),
      '/assets/not-a-blob.glb',
    );
    assert.equal(revokedUrls.length, 3);

    // 6) Active owned blob + upload with BOTH downloadUrl and a distinct blob: localObjectUrl revokes both
    controller.handleModelUploaded(
      makeModel({
        id: 'model-local-3',
        name: 'local_preview_3.glb',
        downloadUrl: undefined,
      }),
      'blob:https://app.spriter.local/preview-3',
    );
    controller.handleModelUploaded(
      makeModel({
        id: 'model-server-replaces-both',
        name: 'server_replaces_both.glb',
        downloadUrl: 'https://minio.local/server_replaces_both.glb?sig=4',
      }),
      'blob:https://app.spriter.local/unused-preview-4',
    );
    assert.deepEqual(revokedUrls, [
      'blob:https://app.spriter.local/preview-1',
      'blob:https://app.spriter.local/preview-2',
      'blob:https://app.spriter.local/unused-superseded-preview',
      'blob:https://app.spriter.local/preview-3',
      'blob:https://app.spriter.local/unused-preview-4',
    ]);

    // 7) dispose() revokes active owned blob URL once (idempotent) and clears dangling blob URL
    controller.handleModelUploaded(
      makeModel({
        id: 'model-local-5',
        name: 'local_preview_5.glb',
        downloadUrl: undefined,
      }),
      'blob:https://app.spriter.local/preview-5',
    );
    controller.dispose();
    controller.dispose();

    assert.deepEqual(revokedUrls, [
      'blob:https://app.spriter.local/preview-1',
      'blob:https://app.spriter.local/preview-2',
      'blob:https://app.spriter.local/unused-superseded-preview',
      'blob:https://app.spriter.local/preview-3',
      'blob:https://app.spriter.local/unused-preview-4',
      'blob:https://app.spriter.local/preview-5',
    ]);
    assert.equal(controller.getSnapshot().modelUrl, '');
  });

  it('4. requestNewUrl() recovers from 403 URL_EXPIRED (P0-2), deduplicates concurrent calls, and handles failures gracefully', async () => {
    let callCount = 0;
    let currentDeferred = createDeferred<ModelSummaryDto>();
    const revokedUrls: string[] = [];

    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-expiring',
      fallbackModelUrl: '/assets/demo-model.glb',
      revokeObjectUrl: (url) => revokedUrls.push(url),
      resolver: {
        getModel(_modelId: string) {
          callCount += 1;
          return currentDeferred.promise;
        },
      },
    });

    // Give controller an owned blob URL first so we verify refresh revokes it too
    controller.handleModelUploaded(
      makeModel({ id: 'model-expiring', name: 'pump.glb', downloadUrl: undefined }),
      'blob:https://app.spriter.local/temp-pump',
    );

    // Fire 3 concurrent requestNewUrl() calls while first refresh is in flight
    const p1 = controller.requestNewUrl();
    const p2 = controller.requestNewUrl();
    const p3 = controller.requestNewUrl();

    assert.equal(p1, p2);
    assert.equal(p2, p3);
    assert.equal(callCount, 1);
    assert.equal(controller.getSnapshot().isRefreshingUrl, true);

    currentDeferred.resolve(
      makeModel({
        id: 'model-expiring',
        name: 'pump.glb',
        downloadUrl: 'https://minio.local/pump.glb?X-Amz-Signature=refreshed-1',
      }),
    );

    const [url1, url2, url3] = await Promise.all([p1, p2, p3]);
    assert.equal(url1, 'https://minio.local/pump.glb?X-Amz-Signature=refreshed-1');
    assert.equal(url2, url1);
    assert.equal(url3, url1);
    assert.equal(controller.getSnapshot().modelUrl, url1);
    assert.equal(controller.getSnapshot().urlRefreshCount, 1);
    assert.equal(controller.getSnapshot().isRefreshingUrl, false);
    assert.equal(controller.getSnapshot().urlError, null);
    assert.deepEqual(revokedUrls, ['blob:https://app.spriter.local/temp-pump']);

    // Next refresh after completion triggers a fresh request and handles failure without losing modelUrl
    currentDeferred = createDeferred<ModelSummaryDto>();
    const failedRefresh = controller.requestNewUrl();
    assert.equal(callCount, 2);
    currentDeferred.reject(new Error('503 S3 temporarily unavailable'));

    const failedResult = await failedRefresh;
    assert.equal(failedResult, null);
    assert.equal(controller.getSnapshot().isRefreshingUrl, false);
    assert.equal(controller.getSnapshot().urlRefreshCount, 1);
    assert.equal(
      controller.getSnapshot().modelUrl,
      'https://minio.local/pump.glb?X-Amz-Signature=refreshed-1',
    );
    assert.match(controller.getSnapshot().urlError ?? '', /503 S3 temporarily unavailable/);

    // Subsequent refresh recovers and clears urlError
    currentDeferred = createDeferred<ModelSummaryDto>();
    const recoveredRefresh = controller.requestNewUrl();
    currentDeferred.resolve(
      makeModel({
        id: 'model-expiring',
        name: 'pump.glb',
        downloadUrl: 'https://minio.local/pump.glb?X-Amz-Signature=refreshed-2',
      }),
    );

    const recoveredUrl = await recoveredRefresh;
    assert.equal(recoveredUrl, 'https://minio.local/pump.glb?X-Amz-Signature=refreshed-2');
    assert.equal(controller.getSnapshot().urlRefreshCount, 2);
    assert.equal(controller.getSnapshot().urlError, null);

    // Missing resolver.getModel returns null and sets urlError
    const noResolverController = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-no-resolver',
      fallbackModelUrl: '/assets/demo-model.glb',
    });
    const noResolverUrl = await noResolverController.requestNewUrl();
    assert.equal(noResolverUrl, null);
    assert.match(noResolverController.getSnapshot().urlError ?? '', /resolver is unavailable/i);
  });

  it('5. reportViewportNotice, clearViewportNotice & handleDragConflict surface notice by default and opt-in recordConflict() when requested (UI-12)', () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const localSnapshot = makeAnnotation({ version: 2, position: [0, 0, 0] });
    store.upsertSnapshot(localSnapshot);

    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-gltf-01',
      fallbackModelUrl: '/assets/demo-model.glb',
      store,
      bridge,
    });

    // Viewport notice surfacing & clearing
    controller.reportViewportNotice('  Pin đã RESOLVED nên vị trí bị khóa.  ');
    assert.equal(
      controller.getSnapshot().viewportNotice,
      'Pin đã RESOLVED nên vị trí bị khóa.',
    );

    controller.clearViewportNotice();
    assert.equal(controller.getSnapshot().viewportNotice, null);

    // Empty / whitespace notice clears state cleanly
    controller.reportViewportNotice('Temporary notice');
    controller.reportViewportNotice('   ');
    assert.equal(controller.getSnapshot().viewportNotice, null);

    // 409 drag conflict: by default surfaces viewportNotice WITHOUT leaving stale activeConflict in store
    const serverSnapshot = makeAnnotation({
      version: 3,
      position: [2.5, 1.0, 0.5],
      status: 'IN_PROGRESS',
    });
    const attemptedPatch = {
      position: [3.25, 1.75, -0.25] as [number, number, number],
      normal: [0, 1, 0] as [number, number, number],
    };

    controller.handleDragConflict(serverSnapshot, attemptedPatch);
    assert.equal(
      store.getActiveConflict(),
      null,
      'Default handleDragConflict must not leave an unconsumed activeConflict in store',
    );
    assert.match(controller.getSnapshot().viewportNotice ?? '', /v3/);

    // Explicit opt-in ({ recordInStore: true }) forwards defensively cloned conflict into store
    controller.handleDragConflict(serverSnapshot, attemptedPatch, undefined, {
      recordInStore: true,
    });

    // Mutate caller references to confirm defensive cloning
    serverSnapshot.position[0] = 999;
    attemptedPatch.position[0] = -999;

    const recorded = store.getActiveConflict();
    assert.ok(recorded, 'Expected AnnotationWorkspaceStore to record activeConflict when recordInStore: true');
    assert.equal(recorded.annotationId, 'ann-drag-1');
    assert.equal(recorded.serverSnapshot.version, 3);
    assert.deepEqual(recorded.serverSnapshot.position, [2.5, 1.0, 0.5]);
    assert.deepEqual(recorded.attemptedPatch.position, [3.25, 1.75, -0.25]);
    assert.deepEqual(recorded.attemptedPatch.normal, [0, 1, 0]);
    assert.match(controller.getSnapshot().viewportNotice ?? '', /v3/);

    // Accepting server snapshot from store resolves conflict cleanly
    const accepted = store.acceptServerConflictSnapshot();
    assert.equal(accepted?.version, 3);
    assert.equal(store.getActiveConflict(), null);
    assert.deepEqual(store.getAnnotations()[0]?.position, [2.5, 1.0, 0.5]);

    // Also works without attached store (graceful degradation even with recordInStore: true)
    const standalone = new LiveModelSessionController({
      mode: 'demo',
      initialModelId: 'model-gltf-01',
      fallbackModelUrl: '/assets/demo-model.glb',
    });
    standalone.handleDragConflict(
      makeAnnotation({ version: 5 }),
      undefined,
      'Custom 409 notice',
      { recordInStore: true },
    );
    assert.equal(standalone.getSnapshot().viewportNotice, 'Custom 409 notice');
  });

  it('6. resetOnLogout() restores defaults, cancels in-flight loads, revokes blob URL, clears store, and disables placement mode (UI-02)', async () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const revokedUrls: string[] = [];
    const deferredLoad = createDeferred<ModelSummaryDto>();

    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-default',
      initialModelName: 'default_turbine.glb',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        getModel: () => deferredLoad.promise,
      },
      store,
      bridge,
      revokeObjectUrl: (url) => revokedUrls.push(url),
    });

    // Populate dirty User A session state
    store.upsertSnapshot(makeAnnotation({ id: 'ann-user-a', version: 2 }));
    store.selectAnnotation('ann-user-a', false);
    bridge.setPlacementMode(true);
    assert.equal(bridge.isPlacementMode(), true);
    bridge.emitSurfacePick({
      position: [1, 2, 3],
      normal: [0, 1, 0],
      cameraState: { position: [5, 5, 5], target: [1, 2, 3] },
      meshName: 'UserA_Mesh',
    });
    // Re-arm placement mode so logout must disable it
    bridge.setPlacementMode(true);
    assert.equal(bridge.isPlacementMode(), true);
    assert.notEqual(store.getPendingPick(), null);

    controller.handleDragConflict(
      makeAnnotation({ id: 'ann-user-a', version: 4 }),
      undefined,
      undefined,
      { recordInStore: true },
    );
    assert.notEqual(store.getActiveConflict(), null);

    controller.handleModelUploaded(
      makeModel({ id: 'model-user-a', name: 'secret_user_a.glb', downloadUrl: undefined }),
      'blob:https://app.spriter.local/secret-user-a',
    );
    controller.reportViewportNotice('User A notice');

    // Start an in-flight load for User A right before logout
    const pendingLoad = controller.loadModel('model-user-a-slow');
    assert.equal(controller.getSnapshot().isRefreshingUrl, true);

    // Execute clean logout reset
    controller.resetOnLogout();

    const afterLogout = controller.getSnapshot();
    assert.equal(afterLogout.activeModelId, 'model-default');
    assert.equal(afterLogout.modelName, 'default_turbine.glb');
    assert.equal(afterLogout.modelUrl, '');
    assert.equal(afterLogout.isRefreshingUrl, false);
    assert.equal(afterLogout.urlError, null);
    assert.equal(afterLogout.viewportNotice, null);
    assert.equal(afterLogout.urlRefreshCount, 0);

    assert.deepEqual(revokedUrls, ['blob:https://app.spriter.local/secret-user-a']);
    assert.equal(bridge.isPlacementMode(), false);
    assert.equal(store.getAnnotations().length, 0);
    assert.equal(store.getSelectedId(), null);
    assert.equal(store.getPendingPick(), null);
    assert.equal(store.getActiveConflict(), null);

    // Stale in-flight User A load resolving after logout must be completely ignored
    deferredLoad.resolve(
      makeModel({
        id: 'model-user-a-slow',
        name: 'leaked_after_logout.glb',
        downloadUrl: 'https://minio.local/leaked.glb',
      }),
    );
    await pendingLoad;

    assert.equal(controller.getSnapshot().activeModelId, 'model-default');
    assert.equal(controller.getSnapshot().modelName, 'default_turbine.glb');
    assert.equal(controller.getSnapshot().modelUrl, '');
    assert.equal(controller.getSnapshot().urlError, null);
  });

  it('7. subscribe() and getSnapshot() satisfy React useSyncExternalStore unbound & referential-stability contracts', () => {
    const controller = new LiveModelSessionController({
      mode: 'demo',
      initialModelId: 'model-gltf-01',
      fallbackModelUrl: '/assets/demo-model.glb',
    });

    // Destructure unbound callbacks just as useSyncExternalStore consumes them
    const { subscribe, getSnapshot } = controller;
    let notifications = 0;
    const unsubscribe = subscribe(() => {
      notifications += 1;
    });

    const snap1 = getSnapshot();
    const snap2 = getSnapshot();
    assert.equal(snap1, snap2, 'Repeated getSnapshot() without mutation must return identical reference');
    assert.equal(Object.isFrozen(snap1), true);

    // No-op clear does not emit notification or allocate a new snapshot
    controller.clearViewportNotice();
    assert.equal(notifications, 0);
    assert.equal(getSnapshot(), snap1);

    // Real mutation emits once and returns a new reference
    controller.reportViewportNotice('Surface pick saved');
    const snap3 = getSnapshot();
    assert.equal(notifications, 1);
    assert.notEqual(snap3, snap1);
    assert.equal(snap3.viewportNotice, 'Surface pick saved');

    // Duplicate value is a no-op
    controller.reportViewportNotice('Surface pick saved');
    assert.equal(notifications, 1);
    assert.equal(getSnapshot(), snap3);

    // Unsubscribe stops further notifications
    unsubscribe();
    controller.clearViewportNotice();
    assert.equal(notifications, 1);
    assert.equal(getSnapshot().viewportNotice, null);
  });

  it('8. requestNewUrl() handles empty downloadUrl, synchronous resolver throws, and stale refresh superseded by upload', async () => {
    // a) Empty downloadUrl from server returns null and records urlError without bumping count
    const emptyUrlController = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-empty-url',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        async getModel(id: string) {
          return makeModel({ id, downloadUrl: '   ' });
        },
      },
    });
    const emptyResult = await emptyUrlController.requestNewUrl();
    assert.equal(emptyResult, null);
    assert.equal(emptyUrlController.getSnapshot().urlRefreshCount, 0);
    assert.match(emptyUrlController.getSnapshot().urlError ?? '', /did not return a download URL/i);

    // b) Synchronous throw in resolver.getModel is caught cleanly and does not lock future refreshes
    let syncThrowAttempts = 0;
    const syncThrowController = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-sync-throw',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        getModel(id: string) {
          syncThrowAttempts += 1;
          if (syncThrowAttempts === 1) {
            throw new Error('Sync auth state error');
          }
          return Promise.resolve(
            makeModel({ id, downloadUrl: 'https://minio.local/recovered.glb?sig=ok' }),
          );
        },
      },
    });
    assert.equal(await syncThrowController.requestNewUrl(), null);
    assert.match(syncThrowController.getSnapshot().urlError ?? '', /Sync auth state error/);
    assert.equal(syncThrowController.getSnapshot().isRefreshingUrl, false);

    // Second attempt succeeds (inFlightRefresh was not wedged)
    assert.equal(
      await syncThrowController.requestNewUrl(),
      'https://minio.local/recovered.glb?sig=ok',
    );
    assert.equal(syncThrowController.getSnapshot().urlRefreshCount, 1);

    // c) In-flight refresh interrupted by handleModelUploaded() is discarded safely
    const slowRefresh = createDeferred<ModelSummaryDto>();
    const raceController = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-old',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        getModel: () => slowRefresh.promise,
      },
    });

    const staleRefreshPromise = raceController.requestNewUrl();
    raceController.handleModelUploaded(
      makeModel({
        id: 'model-new-upload',
        name: 'fresh_upload.glb',
        downloadUrl: 'https://minio.local/fresh_upload.glb?sig=new',
      }),
    );

    slowRefresh.resolve(
      makeModel({
        id: 'model-old',
        name: 'old_model.glb',
        downloadUrl: 'https://minio.local/old_model.glb?sig=stale',
      }),
    );

    const staleRefreshResult = await staleRefreshPromise;
    assert.equal(staleRefreshResult, null);
    assert.equal(raceController.getSnapshot().activeModelId, 'model-new-upload');
    assert.equal(raceController.getSnapshot().modelUrl, 'https://minio.local/fresh_upload.glb?sig=new');
    assert.equal(raceController.getSnapshot().urlRefreshCount, 0);
  });

  it('10. live mode never exposes the demo model: not before sign-in, while loading, after a failed load, or across logout and sign-in', async () => {
    const seen = new Set<string>();
    let answer = createDeferred<ModelSummaryDto>();
    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-1',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: { getModel: () => answer.promise },
    });
    const record = () => seen.add(controller.getSnapshot().modelUrl);
    record();
    controller.subscribe(record);

    const failing = controller.loadModel('model-1');
    assert.equal(controller.getSnapshot().isRefreshingUrl, true);
    assert.equal(controller.getSnapshot().modelUrl, '');
    answer.reject(new Error('503'));
    await failing;
    assert.match(controller.getSnapshot().urlError ?? '', /503/);

    for (const signature of ['first', 'second']) {
      answer = createDeferred<ModelSummaryDto>();
      const loading = controller.loadModel('model-1');
      assert.equal(controller.getSnapshot().modelUrl, '');
      answer.resolve(makeModel({ id: 'model-1', downloadUrl: `https://s3.local/1.glb?sig=${signature}` }));
      await loading;
      controller.resetOnLogout();
    }
    assert.deepEqual([...seen], ['', 'https://s3.local/1.glb?sig=first', 'https://s3.local/1.glb?sig=second']);
  });

  it('11. demo mode still opens on the demo model, also after logout', () => {
    const controller = new LiveModelSessionController({
      mode: 'demo',
      initialModelId: 'model-1',
      fallbackModelUrl: '/assets/demo-model.glb',
    });
    assert.equal(controller.getSnapshot().modelUrl, '/assets/demo-model.glb');
    controller.resetOnLogout();
    assert.equal(controller.getSnapshot().modelUrl, '/assets/demo-model.glb');
  });

  it('12. signing in again to the same model gets a new automatic 403 refresh, still only one per session', async () => {
    let requests = 0;
    const controller = new LiveModelSessionController({
      mode: 'live',
      initialModelId: 'model-1',
      fallbackModelUrl: '/assets/demo-model.glb',
      resolver: {
        async getModel(id) {
          requests += 1;
          return makeModel({ id, downloadUrl: `https://s3.local/1.glb?sig=${requests}` });
        },
      },
    });
    const download = createModelDownloadFetch(
      controller.getSnapshot,
      controller.requestNewUrl,
      async () => new Response(null, { status: 403 }),
    );
    for (const session of [1, 2]) {
      requests = 0;
      await controller.loadModel('model-1');
      await download(controller.getSnapshot().modelUrl);
      assert.equal(requests, 2, `session ${session}: the 403 is refreshed automatically`);
      await download(controller.getSnapshot().modelUrl);
      assert.equal(requests, 2, `session ${session}: a second 403 is left to the manual retry`);
      controller.resetOnLogout();
    }
  });

  it('9. apps/web/src/app/** stays strictly hexagonal (R4/R5: zero three, @react-three/*, features/, adapters/, or viewport/ imports)', () => {
    const appDir = path.resolve(import.meta.dirname, '../src/app');
    const files = fs.readdirSync(appDir).filter((file) => /\.(ts|tsx)$/.test(file));
    assert.ok(files.includes('live-model-session.ts'));
    assert.ok(files.includes('LiveWorkspaceShell.tsx'));
    assert.ok(files.includes('index.ts'));

    const importRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    for (const file of files) {
      const content = fs.readFileSync(path.join(appDir, file), 'utf8');
      let match: RegExpExecArray | null;
      while ((match = importRegex.exec(content)) !== null) {
        const specifier = match[1]!;
        assert.equal(
          specifier === 'three' || specifier.startsWith('three/') || specifier.startsWith('@react-three/'),
          false,
          `R5 violation: ${file} must not import 3D library "${specifier}"`,
        );
        assert.equal(
          specifier.includes('/features/') || specifier.includes('/adapters/') || specifier.includes('/viewport/'),
          false,
          `R4 violation: ${file} must stay decoupled from features/adapters/viewport ("${specifier}")`,
        );
      }
    }
  });
});
