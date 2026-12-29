import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Raycaster, Vector3 } from 'three';
import { createServer } from 'vite';
import {
  type AnnotationDomainSnapshot, type AuthSessionResponseDto, type CreateModelRevisionRequestDto, MAX_MODEL_REVISION_SUMMARY_LENGTH,
  type ModelRevisionSummaryDto, type ModelSummaryDto, type RoomJoinAck, type RoomJoinPayload, type ServerRealtimeEvent,
  filterRevisionsForAnnotation,
} from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import { FakeWorkspaceApi } from '../src/adapters/fake-workspace-api.ts';
import { ApiClientError, HttpAnnotationApi } from '../src/adapters/http-annotation-api.ts';
import { createModelDownloadFetch } from '../src/adapters/model-download.ts';
import { ModelUploadService, uploadBinaryWithProgress } from '../src/adapters/model-upload.ts';
import { SocketRealtimeAdapter, type SocketLike } from '../src/adapters/socket-realtime-adapter.ts';
import { AnnotationThreadPanelController } from '../src/features/annotations/AnnotationThreadController.ts';
import { buildRevisionTargetIds, carryOverUnfinishedPins } from '../src/features/annotations/carry-over-pins.ts';
import { trappedFocusTarget } from '../src/features/annotations/focus-trap.ts';
import { importErrorText, parseImportFile } from '../src/features/annotations/import-file.ts';
import { fetchLatestAnnotation } from '../src/features/annotations/latest-annotation.ts';
import { loadModelAnnotations } from '../src/features/annotations/load-annotations.ts';
import { mergeModels, needsModelSwitcher } from '../src/features/annotations/model-list.ts';
import {
  annotationListMessage, avatarTone, computeFloatingCardPosition, countAnnotationsByStatus, initials, matchesAnnotationQuery,
  nextVisibleAnnotationId, shortDisplayName, workspaceShortcut,
} from '../src/features/annotations/annotation-view.ts';
import { latestTargetedRevision, revisionNotice, revisionScopeLabel } from '../src/features/annotations/model-revisions.ts';
import {
  clampSize, detailsHeightLimits, isTallDetails, resizeByKey, sidebarWidthLimits,
} from '../src/features/annotations/panel-resize.ts';
import type { WorkspaceApiPort } from '../src/features/annotations/workspace-ports.ts';
import { FakeViewportBridge } from '../src/viewport/FakeViewportBridge.ts';
import { createGltfLoader } from '../src/viewport/gltf-loader.ts';
import { ThreeViewportBridge } from '../src/viewport/ThreeViewportBridge.ts';
import type { SurfacePick } from '../src/viewport/bridge.ts';

const base: AnnotationDomainSnapshot = {
  id: 'ann-c-test', modelId: 'model-gltf-01', authorId: 'user-ui-hieu', authorName: 'Hồ Trọng Hiếu',
  status: 'IN_PROGRESS', version: 4, position: [0, 0, 0], normal: [0, 1, 0],
  cameraState: { position: [1, 2, 3], target: [0, 0, 0] },
  comments: [{ id: 'c-1', authorId: 'user-ui-hieu', content: 'Đã kiểm tra góc này trên model.', createdAt: '2026-10-25T00:00:00.000Z' }],
  updatedAt: '2026-10-25T00:00:00.000Z',
};

describe('Stream C — collaboration workflow', () => {
  it('C1: sidebar navigation focuses the camera, but viewport selection only changes the selected row', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const other = { ...base, id: 'ann-other' };
    store.upsertSnapshot(base);
    store.upsertSnapshot(other);
    const flights: Array<string | undefined> = [];
    bridge.attachCameraDriver((_camera, id) => flights.push(id));

    const next = nextVisibleAnnotationId([base, other], base.id, 1);
    store.selectAnnotation(next, true);
    assert.deepEqual(flights, [other.id]);
    bridge.emitPinClick('missing');
    assert.equal(store.getSelectedId(), other.id);
    bridge.emitPinClick(base.id);
    assert.equal(store.getSelectedId(), base.id);
    const selected = bridge.getSnapshot().pins.filter(pin => pin.selected);
    assert.deepEqual(selected.map(pin => pin.id), [base.id]);
    assert.deepEqual(flights, [other.id]);
  });

  it('C2: placement accepts one valid pick and keeps it until the sidebar clears the draft', () => {
    const bridge = new ThreeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const pick: SurfacePick = {
      position: [2, 0, 1], normal: [0, 1, 0], cameraState: base.cameraState, meshName: 'Cover',
    };
    assert.equal(bridge.emitSurfacePick(pick), false);
    assert.equal(store.getPendingPick(), null);
    bridge.setPlacementMode(true);
    assert.equal(bridge.emitSurfacePick({ ...pick, normal: [0, 0, 0] }), false);
    assert.equal(store.getPendingPick(), null);
    assert.equal(bridge.getSnapshot().placementMode, true);

    assert.equal(bridge.emitSurfacePick(pick), true);
    assert.equal(bridge.getSnapshot().placementMode, false);
    assert.equal(bridge.emitSurfacePick({ ...pick, position: [4, 5, 6] }), false);
    assert.deepEqual(store.getPendingPick(), pick);
    store.clearPendingPick();
    assert.equal(store.getPendingPick(), null);
  });

  it('C1/C2: store notifies sidebar, focuses camera on sidebar selection, and captures a valid surface pick', () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    let changes = 0;
    const unsubscribe = store.subscribe(() => { changes += 1; });
    store.upsertSnapshot(base);
    assert.equal(store.getAnnotations().length, 1);
    store.selectAnnotation(base.id, true);
    assert.equal(bridge.getLastFocusedCamera()?.annotationId, base.id);
    assert.equal(bridge.getRenderedPins()[0]?.selected, true);
    bridge.emitSurfacePick({ position: [2, 0, 1], normal: [0, 1, 0], cameraState: base.cameraState });
    assert.deepEqual(store.getPendingPick()?.position, [2, 0, 1]);
    store.clearPendingPick();
    assert.equal(store.getPendingPick(), null);
    assert.ok(changes >= 3);
    unsubscribe();
  });

  it('C1: searches mesh name, author and full discussion beyond the shortened title', () => {
    const item = {
      ...base, meshName: 'Bộ phận cửa trước', authorName: 'Nguyễn Văn Hiếu',
      comments: [
        { ...base.comments[0]!, content: 'Một bình luận đầu tiên dài hơn bốn mươi tám ký tự để tiêu đề bị cắt bớt phần cuối quan trọng' },
        { ...base.comments[0]!, id: 'c-2', content: 'Cần kiểm tra khe hở phía bên phải.' },
      ],
    };
    assert.equal(matchesAnnotationQuery(item, 'cửa trước'), true);
    assert.equal(matchesAnnotationQuery(item, 'nguyễn văn hiếu'), true);
    assert.equal(matchesAnnotationQuery(item, 'phần cuối quan trọng'), true);
    assert.equal(matchesAnnotationQuery(item, 'khe hở phía bên phải'), true);
    assert.equal(matchesAnnotationQuery(item, 'không tồn tại'), false);
  });

  it('C1: status counts follow store snapshots and the search text', () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    store.upsertSnapshot(base);
    store.upsertSnapshot({ ...base, id: 'ann-open', status: 'OPEN', comments: [{ ...base.comments[0]!, content: 'Kiểm tra cửa trước.' }] });
    store.upsertSnapshot({ ...base, id: 'ann-archived', status: 'ARCHIVED', comments: [{ ...base.comments[0]!, content: 'Khu vực khác.' }] });
    assert.deepEqual(countAnnotationsByStatus(store.getAnnotations()), { OPEN: 1, IN_PROGRESS: 1, RESOLVED: 0, ARCHIVED: 1 });
    const matches = store.getAnnotations().filter((item) => matchesAnnotationQuery(item, 'kiểm tra'));
    assert.deepEqual(countAnnotationsByStatus(matches), { OPEN: 1, IN_PROGRESS: 1, RESOLVED: 0, ARCHIVED: 0 });
    store.upsertSnapshot({ ...base, version: 5, status: 'RESOLVED' });
    assert.deepEqual(countAnnotationsByStatus(store.getAnnotations()), { OPEN: 1, IN_PROGRESS: 0, RESOLVED: 1, ARCHIVED: 1 });
  });

  it('C9: resolves workspace shortcuts without intercepting text entry, composition or browser commands', () => {
    const keyEvent = (key: string) => ({
      key, defaultPrevented: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false,
    });
    const context = { editing: false, listFocused: true, placingPin: false };
    const shortcuts = [
      ['n', 'place'], ['N', 'place'], ['Escape', 'cancel'], ['ArrowDown', 'next'],
      ['ArrowUp', 'previous'], ['j', 'next'], ['k', 'previous'],
    ];
    for (const [key, command] of shortcuts) {
      assert.equal(workspaceShortcut(keyEvent(key!), context), command);
      assert.equal(workspaceShortcut(keyEvent(key!), { ...context, editing: true }), undefined);
    }
    for (const modifier of ['defaultPrevented', 'isComposing', 'altKey', 'ctrlKey', 'metaKey']) {
      assert.equal(workspaceShortcut({ ...keyEvent('n'), [modifier]: true }, context), undefined);
    }
    assert.equal(workspaceShortcut(keyEvent('Enter'), context), undefined);
  });

  it('UI-10: only moves the pin list with arrows from inside it and preserves pending placement', () => {
    const event = { key: 'ArrowDown', defaultPrevented: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false };
    const context = { editing: false, listFocused: false, placingPin: false };
    assert.equal(workspaceShortcut(event, context), undefined);
    assert.equal(workspaceShortcut(event, { ...context, listFocused: true }), 'next');
    assert.equal(workspaceShortcut({ ...event, key: 'j' }, context), 'next');

    const placing = { ...context, listFocused: true, placingPin: true };
    for (const key of ['ArrowDown', 'ArrowUp', 'j', 'K']) {
      assert.equal(workspaceShortcut({ ...event, key }, placing), undefined);
    }
    assert.equal(workspaceShortcut({ ...event, key: 'Escape' }, placing), 'cancel');
  });

  it('sidebar toggle: B works unless the user is typing, placing a pin or using a browser command', () => {
    const event = { key: 'b', defaultPrevented: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false };
    const context = { editing: false, listFocused: false, placingPin: false };
    assert.equal(workspaceShortcut(event, context), 'toggle-sidebar');
    assert.equal(workspaceShortcut({ ...event, key: 'B' }, { ...context, listFocused: true }), 'toggle-sidebar');
    assert.equal(workspaceShortcut(event, { ...context, editing: true }), undefined);
    assert.equal(workspaceShortcut(event, { ...context, placingPin: true }), undefined, 'the new-pin form stays visible');
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
      assert.equal(workspaceShortcut({ ...event, [modifier]: true }, context), undefined);
    }
  });

  it('C9: distinguishes loading, fetch errors, an empty model and an empty filter', () => {
    assert.equal(annotationListMessage(true, 'API unavailable', 0, 0)?.kind, 'loading');
    const error = annotationListMessage(false, 'API unavailable', 0, 0);
    assert.equal(error?.kind, 'error');
    assert.match(error?.text ?? '', /API unavailable/);
    assert.equal(annotationListMessage(false, '', 0, 0)?.text, 'Mô hình này chưa có pin.');
    assert.match(annotationListMessage(false, '', 3, 0)?.text ?? '', /bộ lọc hoặc từ khóa/);
    assert.equal(annotationListMessage(false, '', 3, 1), null);
  });

  it('C9: arrow navigation stays inside visible pins and handles an off-filter selection', () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    const open = { ...base, id: 'ann-open', status: 'OPEN' as const };
    const resolved = { ...base, id: 'ann-resolved', status: 'RESOLVED' as const };
    const hidden = { ...base, id: 'ann-hidden', status: 'ARCHIVED' as const };
    for (const item of [open, resolved, hidden]) store.upsertSnapshot(item);
    const visible = store.getAnnotations().filter((item) => item.status !== 'ARCHIVED');
    assert.equal(nextVisibleAnnotationId([], null, 1), null);
    assert.equal(nextVisibleAnnotationId(visible, hidden.id, 1), open.id);
    assert.equal(nextVisibleAnnotationId(visible, hidden.id, -1), resolved.id);
    const next = nextVisibleAnnotationId(visible, open.id, 1);
    assert.equal(next, resolved.id);
    store.selectAnnotation(next, true);
    assert.equal(bridge.getLastFocusedCamera()?.annotationId, resolved.id);
    assert.equal(nextVisibleAnnotationId(visible, resolved.id, 1), open.id);
    assert.equal(nextVisibleAnnotationId(visible, open.id, -1), resolved.id);
  });

  it('C3/C8: preserves a status attempt on 409, can accept server, and refuses invalid retry', async () => {
    // FakeWorkspaceApi has separate seed data; use a controlled port for this race.
    const port = {
      async patchAnnotation(_id: string, payload: { expectedVersion: number }) {
        if (payload.expectedVersion === 4) return { ok: false as const, statusCode: 409 as const, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: { ...base, version: 5 } };
        return { ok: true as const, data: { ...base, version: 6, status: 'RESOLVED' as const } };
      },
    };
    const controller = new AnnotationThreadPanelController(base, port, { onAnnotationUpdated: () => {} });
    await assert.rejects(controller.updateStatus('RESOLVED'), /CONCURRENCY_CONFLICT/);
    assert.equal(controller.getPendingStatusAttempt(), 'RESOLVED');
    await controller.retryPendingStatusOnLatestVersion();
    assert.equal(controller.getSnapshot().version, 6);
    assert.equal(controller.getConflictState(), null);

    const archivedPort = {
      async patchAnnotation() { return { ok: false as const, statusCode: 409 as const, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: { ...base, status: 'ARCHIVED' as const, version: 5 } }; },
    };
    const blocked = new AnnotationThreadPanelController(base, archivedPort, { onAnnotationUpdated: () => {} });
    await assert.rejects(blocked.updateStatus('RESOLVED'), /CONCURRENCY_CONFLICT/);
    await assert.rejects(blocked.retryPendingStatusOnLatestVersion(), /DOMAIN_PRECHECK_REJECTED/);
    assert.equal(blocked.getConflictState()?.version, 5, 'invalid retry must retain conflict details');
    assert.equal(blocked.acceptServerConflictSnapshot().status, 'ARCHIVED');
    assert.equal(blocked.getPendingStatusAttempt(), null);
  });

  it('UI-07: retries on the newest observed version and preserves the intent after another 409 or a network failure', async () => {
    const patchedVersions: number[] = [];
    const controller = new AnnotationThreadPanelController(base, {
      async patchAnnotation(_id, { expectedVersion }) {
        patchedVersions.push(expectedVersion);
        switch (patchedVersions.length) {
          case 1:
            return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: { ...base, version: 5 } };
          case 2:
            return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: { ...base, version: 8 } };
          case 3:
            throw new TypeError('Network unavailable');
          default:
            return { ok: true, data: { ...base, status: 'RESOLVED', version: 9 } };
        }
      },
    }, { onAnnotationUpdated: () => {} });

    await assert.rejects(controller.updateStatus('RESOLVED'), /CONCURRENCY_CONFLICT:v5/);
    await assert.rejects(controller.retryPendingStatusOnLatestVersion({ ...base, version: 7 }), /CONCURRENCY_CONFLICT:v8/);
    await assert.rejects(controller.retryPendingStatusOnLatestVersion({ ...base, version: 6 }), /Network unavailable/);
    assert.equal(controller.getConflictState()?.version, 8);
    assert.equal(controller.getPendingStatusAttempt(), 'RESOLVED');
    await controller.retryPendingStatusOnLatestVersion();
    assert.deepEqual(patchedVersions, [4, 7, 8, 8]);
    assert.equal(controller.getSnapshot().status, 'RESOLVED');
    assert.equal(controller.getConflictState(), null);
  });

  it('C4: import checks file hash and reports invalid items before changing the mock workspace', async () => {
    const api = new FakeWorkspaceApi();
    const payload = await api.exportAnnotations('model-gltf-01');
    const originalCount = (await api.listAnnotations('model-gltf-01')).totalCount;
    const mismatch = { ...payload, modelMeta: { ...payload.modelMeta, fileHash: 'different-hash' } };
    await assert.rejects(api.importAnnotations('model-gltf-01', { mode: 'STRICT', payload: mismatch }), (error: unknown) => error instanceof ApiClientError && error.detail.errorCode === 'IMPORT_MODEL_HASH_MISMATCH');
    const invalid = { ...payload, annotations: [{ ...payload.annotations[0]!, status: 'RESOLVED' as const, comments: [] }] };
    await assert.rejects(api.importAnnotations('model-gltf-01', { payload: invalid }), (error: unknown) => error instanceof ApiClientError && error.detail.itemErrors?.[0]?.reasonCode === 'MISSING_RESOLUTION_COMMENT');
    assert.equal((await api.listAnnotations('model-gltf-01')).totalCount, originalCount);
    const imported = await api.importAnnotations('model-gltf-01', { mode: 'FORCE_HASH_MISMATCH', payload: mismatch });
    assert.equal(imported.importedCount, payload.annotations.length);
  });

  it('C8: refreshes a conflict from the API before retry if its realtime update is delayed', async () => {
    const conflict = { ...base, version: 5 };
    const latest = { ...conflict, version: 6 };
    const expectedVersions: number[] = [];
    const controller = new AnnotationThreadPanelController(base, {
      async patchAnnotation(_id, { expectedVersion }) {
        expectedVersions.push(expectedVersion);
        if (expectedVersion !== latest.version) {
          return { ok: false, statusCode: 409, errorCode: 'CONCURRENCY_CONFLICT', serverSnapshot: conflict };
        }
        return { ok: true, data: { ...latest, version: 7, status: 'RESOLVED' } };
      },
    }, { onAnnotationUpdated: () => {} });
    await assert.rejects(controller.updateStatus('RESOLVED'), /CONCURRENCY_CONFLICT:v5/);

    const cursors: Array<string | undefined> = [];
    const api = new HttpAnnotationApi('http://api.local', async (url, init) => {
      const request = new URL(String(url));
      assert.equal(request.pathname, `/api/v1/models/${base.modelId}/annotations`);
      assert.equal(request.searchParams.get('updatedAfter'), conflict.updatedAt);
      assert.equal(init?.cache, 'no-store');
      const cursor = request.searchParams.get('cursor');
      cursors.push(cursor ?? undefined);
      return Response.json(cursor
        ? { items: [latest], nextCursor: null }
        : { items: [{ ...base, id: 'another-pin' }], nextCursor: 'another-pin' });
    });
    const fresh = await fetchLatestAnnotation(api, conflict, new AbortController().signal);
    await controller.retryPendingStatusOnLatestVersion(fresh);

    assert.deepEqual(cursors, [undefined, 'another-pin']);
    assert.deepEqual(expectedVersions, [4, 6]);
    assert.equal(controller.getSnapshot().version, 7);
    assert.equal(controller.getSnapshot().status, 'RESOLVED');
    assert.equal(controller.getConflictState(), null);
  });

  it('C5: HTTP adapter calls the default fetch with the global receiver', async (t) => {
    const response = { items: [], nextCursor: null, totalCount: 0, serverTime: '2026-10-25T01:00:00.000Z' };
    t.mock.method(globalThis, 'fetch', async function (this: unknown) {
      assert.ok(this === globalThis, 'browser fetch requires the global receiver');
      return Response.json(response);
    });

    const api = new HttpAnnotationApi('http://api.local');
    assert.deepEqual(await api.listAnnotations('model-gltf-01'), response);
  });

  it('C5: HTTP adapter sends expectedVersion and reads 409/422 without overwriting the client state', async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    let status = 409;
    const fetchFake: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get('Authorization') });
      return new Response(JSON.stringify(status === 409
        ? { errorCode: 'CONCURRENCY_CONFLICT', message: 'Conflict', currentVersion: 5, serverSnapshot: { ...base, version: 5 } }
        : { errorCode: 'MISSING_RESOLUTION_COMMENT', message: 'Missing explanation' }), { status, headers: { 'Content-Type': 'application/json' } });
    };
    const api = new HttpAnnotationApi('http://api.local', fetchFake);
    api.setAccessToken('test-token');
    const conflict = await api.patchAnnotation(base.id, { expectedVersion: 4, status: 'RESOLVED' });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.serverSnapshot?.version, 5);
    assert.equal(calls[0]?.body && (calls[0].body as { expectedVersion: number }).expectedVersion, 4);
    assert.equal(calls[0]?.auth, 'Bearer test-token');
    status = 422;
    const invalid = await api.patchAnnotation(base.id, { expectedVersion: 5, status: 'RESOLVED' });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.errorCode, 'MISSING_RESOLUTION_COMMENT');
    assert.match(calls[0]!.url, /\/api\/v1\/annotations\/ann-c-test$/);
  });

  it('issue #53: loads the uploaded model by ID and authenticates the encoded metadata endpoint', async () => {
    const fake = new FakeWorkspaceApi();
    const seeded = await fake.getModel('model-gltf-01');
    const file = new File(['fixture'], 'fixture.glb');
    const uploader = new ModelUploadService(fake, async () => {}, async () => '0'.repeat(64));
    const uploaded = await uploader.upload(file, () => {});
    assert.equal(uploaded.name, file.name);
    assert.deepEqual(await fake.getModel(uploaded.id), uploaded);
    assert.deepEqual(await fake.getModel(seeded.id), seeded);

    const serverModel = { ...uploaded, downloadUrl: 'https://storage.example/model.glb' };
    const api = new HttpAnnotationApi('https://api.example', async (url, init) => {
      assert.equal(String(url), 'https://api.example/api/v1/models/model%20%2F%2053');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-token');
      return Response.json(serverModel);
    });
    api.setAccessToken('fixture-token');
    assert.deepEqual(await api.getModel('model / 53'), serverModel);
  });

  it('issue #53: recovers from one 403, ignores superseded loads, and rearms after success', async () => {
    const active = { activeModelId: 'model-53', modelUrl: '/expired.glb', isRefreshingUrl: false, urlRefreshCount: 0 };
    let status = 403;
    let requestCount = 0;
    const fetchModel = createModelDownloadFetch(
      () => active,
      async () => {
        requestCount += 1;
        active.modelUrl = '/replacement-' + requestCount + '.glb';
        active.urlRefreshCount += 1;
        return active.modelUrl;
      },
      async () => new Response(null, { status }),
    );

    const aborted = new AbortController();
    aborted.abort();
    await fetchModel(active.modelUrl, { signal: aborted.signal });
    await fetchModel('/superseded.glb');
    active.isRefreshingUrl = true;
    await fetchModel(active.modelUrl);
    assert.equal(requestCount, 0);

    active.isRefreshingUrl = false;
    assert.equal((await fetchModel(active.modelUrl)).status, 403);
    assert.equal(active.modelUrl, '/replacement-1.glb');
    await fetchModel(active.modelUrl);
    assert.equal(requestCount, 1, 'a second 403 leaves manual retry available');
    status = 200;
    await fetchModel(active.modelUrl);
    status = 403;
    await fetchModel(active.modelUrl);
    assert.equal(requestCount, 2, 'success re-enables auto renewal');
  });

  it('ignores a delayed 403 after a successful renewal returns the same signed URL', async () => {
    const initial = {
      activeModelId: 'uploaded-model',
      modelUrl: 'https://storage.example/uploaded.glb',
      isRefreshingUrl: false,
      urlRefreshCount: 0,
    };
    let active = initial;
    let refreshes = 0;
    const pending = Promise.withResolvers<Response>();
    const fetchModel = createModelDownloadFetch(
      () => active,
      async () => {
        refreshes += 1;
        return active.modelUrl;
      },
      async (_input, init) => {
        assert.equal(init?.cache, 'no-store');
        return pending.promise;
      },
    );

    const supersededLoad = fetchModel(initial.modelUrl);
    active = { ...initial, urlRefreshCount: 1 };
    pending.resolve(new Response(null, { status: 403 }));
    assert.equal((await supersededLoad).status, 403);
    assert.equal(refreshes, 0);
  });

  it('issue #53: realtime catch-up after stop cannot add pins from an old model', async () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const fake = new FakeWorkspaceApi();
    const socket: SocketLike = { connected: false, on() {}, off() {}, emit() {} };
    let resolvePage!: (page: Awaited<ReturnType<typeof fake.listAnnotations>>) => void;
    fake.listAnnotations = () => new Promise((resolve) => { resolvePage = resolve; });
    const adapter = new SocketRealtimeAdapter(socket, base.modelId, store, fake);
    adapter.start();
    const pending = adapter.catchUp();
    adapter.stop();
    const nextModelPin = { ...base, id: 'new-model-pin', modelId: 'new-model' };
    store.upsertSnapshot(nextModelPin);
    resolvePage({ items: [base], nextCursor: null, totalCount: 1, serverTime: base.updatedAt });
    await pending;
    assert.deepEqual(store.getAnnotations(), [nextModelPin]);
  });

  it('C6: upload flow hashes, requests URL, PUTs binary with progress, then confirms', async () => {
    const sequence: string[] = [];
    const api = new FakeWorkspaceApi();
    api.requestUploadUrl = async (body) => { sequence.push(`url:${body.fileHash}`); return { modelId: 'uploaded-model', uploadUrl: 'mock://put', storageKey: 'demo/test.glb', expiresInSeconds: 900, maxApiJsonBodyBytes: 1_048_576 }; };
    api.confirmUpload = async (id, body) => { sequence.push(`confirm:${id}:${body.fileHash}`); return { id, name: 'test.glb', storageKey: 'demo/test.glb', fileSize: body.fileSize, fileHash: body.fileHash, status: 'READY', uploadedBy: 'u-1', createdAt: new Date().toISOString() }; };
    const file = new File([new Uint8Array([1, 2, 3])], 'test.glb');
    const uploader = new ModelUploadService(api, async (_url, _file, progress) => { sequence.push('put'); progress(100); }, async () => 'abc123');
    const progress: number[] = [];
    const model = await uploader.upload(file, (value) => progress.push(value));
    assert.deepEqual(sequence, ['url:abc123', 'put', 'confirm:uploaded-model:abc123']);
    assert.deepEqual(progress, [100]);
    assert.equal(model.status, 'READY');
  });

  it('C6: requests a JSON glTF upload even when the browser omits the MIME type', async (t) => {
    const api = new FakeWorkspaceApi();
    const request = t.mock.method(api, 'requestUploadUrl');
    const file = new File(['{"asset":{"version":"2.0"}}'], 'scene.GLTF');
    const uploader = new ModelUploadService(api, async (_url, payload) => {
      assert.equal(payload, file);
    });
    await uploader.upload(file, () => {});
    const metadata = request.mock.calls[0]!.arguments[0];
    assert.equal(metadata.contentType, 'model/gltf+json');
    assert.equal(metadata.fileSize, file.size);
    assert.equal(metadata.fileName, file.name);
  });

  it('C6: rejects empty models and unsupported extensions before hashing or requesting storage', async (t) => {
    const api = new FakeWorkspaceApi();
    const request = t.mock.method(api, 'requestUploadUrl');
    const hash = t.mock.fn(async () => 'unused');
    const uploader = new ModelUploadService(api, undefined, hash);
    for (const name of ['empty.glb', 'empty.gltf']) {
      await assert.rejects(uploader.upload(new File([], name), () => {}), /rỗng/);
    }
    await assert.rejects(uploader.upload(new File(['data'], 'scene.glb.txt'), () => {}), /\.glb hoặc \.gltf/);
    assert.equal(hash.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 0);
  });

  it('C7: realtime adapter ignores old versions, applies a newer snapshot and fetches a detected gap', async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const socket: SocketLike = {
      on(event, handler) { handlers.set(event, handler); },
      off(event) { handlers.delete(event); },
      emit(_event: string, _payload: RoomJoinPayload, ack: (response: RoomJoinAck) => void) {
        ack({ ok: true, room: 'model:model-gltf-01', serverTime: '2026-10-25T01:00:00.000Z' });
      },
    };
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    store.upsertSnapshot({ ...base, version: 1 });
    let fetches = 0;
    const api = new FakeWorkspaceApi();
    api.listAnnotations = async () => { fetches += 1; return { items: [], nextCursor: null, totalCount: 0, serverTime: '2026-10-25T01:00:00.000Z' }; };
    let realtimeError: unknown;
    const adapter = new SocketRealtimeAdapter(
      socket, 'model-gltf-01', store, api,
      (error) => { realtimeError = error; },
      () => { realtimeError = undefined; },
    );
    adapter.start();
    await new Promise((resolve) => setImmediate(resolve));
    const disconnected = new Error('connection interrupted');
    handlers.get('connect_error')?.(disconnected);
    assert.equal(realtimeError, disconnected);
    handlers.get('connect')?.();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(realtimeError, undefined, 'successful reconnect clears the connection error');
    handlers.get('annotation:updated')?.({ type: 'annotation:updated', eventId: 'old', modelId: 'model-gltf-01', emittedAt: '', previousVersion: 0, annotation: { ...base, version: 1 } } satisfies ServerRealtimeEvent);
    assert.equal(store.getAnnotations()[0]?.version, 1);
    const fetchesBeforeGap = fetches;
    handlers.get('annotation:updated')?.({ type: 'annotation:updated', eventId: 'new', modelId: 'model-gltf-01', emittedAt: '', previousVersion: 3, annotation: { ...base, version: 4 } } satisfies ServerRealtimeEvent);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.getAnnotations()[0]?.version, 4);
    assert.equal(fetches, fetchesBeforeGap + 1, 'version-gap catch-up should fetch after reconnect');
    assert.equal(store.hasMissedVersionGap(), false);
    adapter.stop();
    assert.equal(handlers.size, 0);
  });

  it('#51: an import updates existing demo pins on a new version and leaves unlisted pins intact', async () => {
    const api = new FakeWorkspaceApi();
    const payload = await api.exportAnnotations(base.modelId);
    const previous = payload.annotations.find((pin) => pin.status === 'IN_PROGRESS')!;
    const added = { ...base, id: 'imported-only' };
    const result = await api.importAnnotations(base.modelId, {
      payload: { ...payload, annotations: [{ ...previous, version: 1, position: [4, 0, 2] }, added] },
    });
    assert.equal(result.annotations[0]?.version, previous.version + 1);
    assert.deepEqual(result.annotations[0]?.position, [4, 0, 2]);
    assert.equal(result.annotations[1]?.version, added.version);
    const reloaded = await api.listAnnotations(base.modelId);
    assert.equal(reloaded.totalCount, payload.annotations.length + 1);
    assert.ok(reloaded.items.some((pin) => pin.id === payload.annotations[0]?.id));
  });

  it('#51: switching credentials aborts outstanding API work without cancelling the new session', async () => {
    const pending = Promise.withResolvers<Response>();
    const calls: Array<{ token: string | null; signal?: AbortSignal | null }> = [];
    const newPage = { items: [], nextCursor: null, totalCount: 0, serverTime: base.updatedAt };
    const api = new HttpAnnotationApi('http://api.local', async (_url, request) => {
      calls.push({ token: new Headers(request?.headers).get('Authorization'), signal: request?.signal });
      return calls.length === 1 ? pending.promise : Response.json(newPage);
    });
    api.setAccessToken('session-a');
    const stale = api.listAnnotations(base.modelId);
    api.setAccessToken('session-a');
    assert.equal(calls[0]?.signal?.aborted, false);
    api.setAccessToken(null);
    api.setAccessToken('session-b');
    assert.equal(calls[0]?.signal?.aborted, true);
    assert.deepEqual(await api.listAnnotations(base.modelId), newPage);
    pending.resolve(Response.json({ ...newPage, items: [base], totalCount: 1 }));
    await assert.rejects(stale, { name: 'AbortError' });
    assert.deepEqual(calls.map(({ token }) => token), ['Bearer session-a', 'Bearer session-b']);
  });

  it('#51: logging out while an upload is pending prevents confirmation under the next session', async (t) => {
    const api = new FakeWorkspaceApi();
    const confirm = t.mock.method(api, 'confirmUpload');
    const putStarted = Promise.withResolvers<void>();
    const releasePut = Promise.withResolvers<void>();
    const lifetime = new AbortController();
    const uploader = new ModelUploadService(api, async () => {
      putStarted.resolve();
      return releasePut.promise;
    }, async () => 'review-hash');
    const uploading = uploader.upload(new File(['model'], 'scene.glb'), () => {}, lifetime.signal);
    await putStarted.promise;
    lifetime.abort();
    releasePut.resolve();
    await assert.rejects(uploading, { name: 'AbortError' });
    assert.equal(confirm.mock.callCount(), 0);
  });

  it('#51: stopping realtime drops a late room acknowledgement and late catch-up page', async () => {
    const joined = Promise.withResolvers<(ack: RoomJoinAck) => void>();
    const pending = Promise.withResolvers<Awaited<ReturnType<FakeWorkspaceApi['listAnnotations']>>>();
    const socket: SocketLike = {
      on() {},
      off() {},
      emit(_event, _payload, ack) { joined.resolve(ack); },
    };
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const api = new FakeWorkspaceApi();
    api.listAnnotations = () => pending.promise;
    let synchronized = false;
    const adapter = new SocketRealtimeAdapter(socket, base.modelId, store, api, undefined, () => {
      synchronized = true;
    });
    adapter.start();
    const lateAck = await joined.promise;
    const catchUp = adapter.catchUp();
    adapter.stop();
    store.clearAll();
    const nextSessionPin = { ...base, id: 'next-session' };
    store.upsertSnapshot(nextSessionPin);
    lateAck({ ok: true, room: 'model:' + base.modelId, serverTime: base.updatedAt, missedAnnotations: [base] });
    pending.resolve({ items: [base], nextCursor: 'another-page', totalCount: 1, serverTime: base.updatedAt });
    await catchUp;
    assert.deepEqual(store.getAnnotations(), [nextSessionPin]);
    assert.equal(synchronized, false);
  });

});

describe('Stream C — user identity display', () => {
  const seededUsers = ['Nekover2 (Tech Lead)', 'Hoàng Đức Huy (3D Viewport)', 'Hồ Trọng Hiếu (Collab UI)'];

  it('initials ignore a role written in parentheses after the name', () => {
    assert.deepEqual(seededUsers.map(initials), ['NE', 'ĐH', 'TH']);
    assert.equal(initials('Hồ Trọng Hiếu'), 'TH');
  });

  it('initials keep Vietnamese diacritics, also when the name uses combining marks', () => {
    assert.equal(initials('Nguyễn Ánh Ổn'), 'ÁỔ');
    assert.equal(initials('Nguyễn Ánh Ổn'.normalize('NFD')), 'ÁỔ');
    assert.equal(initials('đỗ đức'), 'ĐĐ');
  });

  it('initials use two letters of a single-word name and skip leading symbols', () => {
    assert.equal(initials('Alice'), 'AL');
    assert.equal(initials('X'), 'X');
    assert.equal(initials('@alice'), 'AL');
    assert.equal(initials('"Mai" - #Lan'), 'ML');
  });

  it('initials always return something to show', () => {
    assert.equal(initials(''), '?');
    assert.equal(initials('  -- '), '?');
    assert.equal(initials('(Collab UI)'), 'CU');
  });

  it('shortDisplayName removes only trailing parentheses and never returns an empty name', () => {
    assert.deepEqual(seededUsers.map(shortDisplayName), ['Nekover2', 'Hoàng Đức Huy', 'Hồ Trọng Hiếu']);
    assert.equal(shortDisplayName('Lan (Mai) Trần'), 'Lan (Mai) Trần');
    assert.equal(shortDisplayName('Lan (QA) (Remote) '), 'Lan');
    assert.equal(shortDisplayName('(Collab UI)'), '(Collab UI)');
  });

  it('avatarTone is stable for one person, and different for the three seeded users', () => {
    assert.equal(avatarTone('Hồ Trọng Hiếu (Collab UI)'), avatarTone('Hồ Trọng Hiếu'));
    assert.equal(avatarTone('Hồ Trọng Hiếu'.normalize('NFD')), avatarTone('Hồ Trọng Hiếu'));
    assert.equal(new Set(seededUsers.map(avatarTone)).size, seededUsers.length);
  });

  it('avatarTone returns only known tones and uses all of them', () => {
    const tones = new Set(Array.from({ length: 100 }, (_, index) => avatarTone(`Reviewer ${index}`)));
    assert.deepEqual([...tones].sort(), ['mint', 'peach', 'sky', 'violet']);
  });
});

describe('Stream C — floating pin cards', () => {
  const container = { width: 1000, height: 700 };
  const card = { width: 320, height: 250 };
  const margin = { top: 64, bottom: 104, side: 18 };
  const place = (x: number, y: number) => computeFloatingCardPosition({ x, y }, container, card, margin);

  it('places the card 18px to the right of the pin, centred on it', () => {
    assert.deepEqual(place(300, 350), { left: 318, top: 225, placement: 'right' });
  });

  it('flips to the left when the right side has no room', () => {
    assert.deepEqual(place(900, 350), { left: 900 - 18 - 320, top: 225, placement: 'left' });
  });

  it('keeps the card clear of the top bar, the footer and the 3D controls', () => {
    assert.deepEqual(place(300, 5), { left: 318, top: 64, placement: 'right' });
    assert.deepEqual(place(300, 695), { left: 318, top: 700 - 250 - 104, placement: 'right' });
  });

  it('goes above or below the pin in a narrow viewer, and clamps to the side edges', () => {
    const narrow = { width: 400, height: 800 };
    const at = (x: number, y: number) => computeFloatingCardPosition({ x, y }, narrow, card, margin);
    assert.deepEqual(at(200, 600), { left: 40, top: 600 - 18 - 250, placement: 'top' });
    assert.deepEqual(at(200, 100), { left: 40, top: 118, placement: 'bottom' });
    assert.equal(at(60, 600).left, 18);
    assert.equal(at(340, 600).left, 400 - 320 - 18);
  });

  it('stays inside the margins and never covers a visible pin, for every pin position', () => {
    for (let x = 0; x <= container.width; x += 25) {
      for (let y = 0; y <= container.height; y += 25) {
        const { left, top } = place(x, y);
        assert.ok(left >= 18 && left <= 1000 - 320 - 18, `left at ${x},${y}`);
        assert.ok(top >= 64 && top <= 700 - 250 - 104, `top at ${x},${y}`);
        const covered = x > left && x < left + 320 && y > top && y < top + 250;
        assert.equal(covered, false, `pin covered at ${x},${y}`);
      }
    }
  });

  it('starts at the top-left margin when the card is larger than the viewer', () => {
    const { left, top } = computeFloatingCardPosition({ x: 100, y: 100 }, { width: 200, height: 200 }, card, margin);
    assert.deepEqual({ left, top }, { left: 18, top: 64 });
  });

  it('prefers the requested side and falls back when it has no room', () => {
    const pill = { width: 200, height: 60 };
    const above = (y: number) => computeFloatingCardPosition({ x: 500, y }, container, pill, margin,
      { gap: 16, prefer: ['top', 'bottom'] });
    assert.deepEqual(above(350), { left: 400, top: 350 - 16 - 60, placement: 'top' });
    assert.deepEqual(above(80), { left: 400, top: 96, placement: 'bottom' });
  });
});

/** Rejects with an ApiClientError of this status and code. */
const apiError = (statusCode: number, errorCode: string) => (error: unknown) => {
  assert.ok(error instanceof ApiClientError, String(error));
  assert.deepEqual([error.statusCode, error.detail.errorCode], [statusCode, errorCode]);
  return true;
};
const importReasons = (...reasons: string[]) => (error: unknown) => {
  assert.ok(error instanceof ApiClientError, String(error));
  assert.equal(error.detail.errorCode, 'IMPORT_VALIDATION_FAILED');
  assert.deepEqual(error.detail.itemErrors?.map((item) => item.reasonCode), reasons);
  return true;
};
const modelId = base.modelId;

async function uploadDemoModel(api: FakeWorkspaceApi, name: string, hash = '1'.repeat(64)): Promise<ModelSummaryDto> {
  return new ModelUploadService(api, async () => {}, async () => hash).upload(new File(['glTF'], name), () => {});
}

describe('Stream C — demo pins on demo-model.glb', () => {
  it('every seeded pin touches the mesh it names, faces outwards, and is not hidden from its own camera', async () => {
    const glb = fs.readFileSync(new URL('../src/viewport/assets/demo-model.glb', import.meta.url));
    const { scene } = await createGltfLoader().parseAsync(new Uint8Array(glb).buffer, '');
    scene.updateMatrixWorld(true);
    const { items } = await new FakeWorkspaceApi().listAnnotations(modelId);
    assert.equal(items.length, 3);
    for (const pin of items) {
      const position = new Vector3(...pin.position);
      const normal = new Vector3(...pin.normal);
      const surface = new Raycaster(position.clone().addScaledVector(normal, 0.5), normal.clone().negate()).intersectObject(scene, true)[0];
      assert.equal(surface?.object.name, pin.meshName, pin.id);
      assert.ok(surface.point.distanceTo(position) < 1e-3, `${pin.id} is off the surface`);
      const faceNormal = surface.face!.normal.clone().transformDirection(surface.object.matrixWorld);
      assert.ok(faceNormal.distanceTo(normal) < 1e-3, `${pin.id} normal`);

      const camera = new Vector3(...pin.cameraState.position);
      const toPin = position.clone().sub(camera).normalize();
      const seen = new Raycaster(camera, toPin).intersectObject(scene, true)[0];
      assert.ok(seen && seen.point.distanceTo(position) < 1e-3, `${pin.id} is hidden from its camera`);
      const view = new Vector3(...pin.cameraState.target).sub(camera).normalize();
      assert.ok(toPin.angleTo(view) < Math.PI / 9, `${pin.id} is framed`);
    }
  });
});

describe('Stream C — delete a pin', () => {
  it('the demo API lets only the author or a lead delete, as the shared policy says', async () => {
    const api = new FakeWorkspaceApi();
    assert.deepEqual(await api.deleteAnnotation('ann-demo-1'), { deletedId: 'ann-demo-1' });
    await assert.rejects(api.deleteAnnotation('ann-demo-1'), apiError(404, 'ANNOTATION_NOT_FOUND'));
    await assert.rejects(api.deleteAnnotation('ann-demo-2'), apiError(403, 'FORBIDDEN_OPERATION'));
    assert.deepEqual((await api.listAnnotations(modelId)).items.map((pin) => pin.id), ['ann-demo-2', 'ann-demo-3']);
  });

  it('the HTTP adapter sends an authenticated DELETE to the encoded pin', async () => {
    const api = new HttpAnnotationApi('http://api.local', async (url, init) => {
      assert.equal(String(url), 'http://api.local/api/v1/annotations/pin%20%2F1');
      assert.equal(init?.method, 'DELETE');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer t');
      return Response.json({ deletedId: 'pin /1' });
    });
    api.setAccessToken('t');
    assert.deepEqual(await api.deleteAnnotation('pin /1'), { deletedId: 'pin /1' });
  });
});

describe('Stream C — several models', () => {
  it('the demo API keeps every uploaded model, and pins, export and import belong to one of them', async () => {
    const api = new FakeWorkspaceApi();
    const first = await uploadDemoModel(api, 'first.glb', '1'.repeat(64));
    const second = await uploadDemoModel(api, 'second.glb', '2'.repeat(64));
    assert.deepEqual((await api.listModels()).items.map((model) => model.id), [modelId, first.id, second.id]);
    assert.deepEqual(await api.getModel(first.id), first);

    const exported = await api.exportAnnotations(first.id);
    assert.deepEqual(exported.modelMeta, { name: 'first.glb', fileHash: first.fileHash });
    assert.deepEqual(exported.annotations, []);
    const payload = { ...exported, annotations: [{ ...base, id: 'only-first' }] };
    await api.importAnnotations(first.id, { payload });
    assert.equal((await api.listAnnotations(first.id)).totalCount, 1);
    await assert.rejects(api.importAnnotations(second.id, { payload }), apiError(409, 'IMPORT_MODEL_HASH_MISMATCH'));

    for (const call of [api.getModel('nope'), api.exportAnnotations('nope'), api.importAnnotations('nope', { payload })]) {
      await assert.rejects(call, apiError(404, 'MODEL_NOT_FOUND'));
    }
  });

  it('the HTTP adapter reads GET /api/v1/models', async () => {
    const api = new HttpAnnotationApi('http://api.local', async (url) => {
      assert.equal(String(url), 'http://api.local/api/v1/models');
      return Response.json({ items: [] });
    });
    assert.deepEqual(await api.listModels(), { items: [] });
  });

  it('the switcher list replaces a model by ID and leaves out unfinished uploads', () => {
    const model = (id: string, over: Partial<ModelSummaryDto> = {}): ModelSummaryDto => ({
      id, name: `${id}.glb`, storageKey: id, fileSize: 1, fileHash: 'h', status: 'READY', uploadedBy: 'u', createdAt: base.updatedAt, ...over,
    });
    const merged = mergeModels([model('a'), model('b')], [model('b', { name: 'new.glb' }), model('c', { status: 'UPLOAD_PENDING' })]);
    assert.deepEqual(merged.map((item) => item.name), ['a.glb', 'new.glb']);
  });

  it('the switcher is shown when there is another model to open, also when the only one is not the active one', () => {
    const [a, b] = ['a', 'b'].map((id): ModelSummaryDto => ({
      id, name: `${id}.glb`, storageKey: id, fileSize: 1, fileHash: 'h', status: 'READY', uploadedBy: 'u', createdAt: base.updatedAt,
    }));
    assert.equal(needsModelSwitcher([], 'a'), false);
    assert.equal(needsModelSwitcher([a!], 'a'), false);
    assert.equal(needsModelSwitcher([b!], 'a'), true);
    assert.equal(needsModelSwitcher([a!, b!], 'a'), true);
  });
});

describe('Stream C — import and pagination of the demo API match the backend', () => {
  it('rejects duplicate IDs, pins of another model, archived pins and moved resolved pins, and writes nothing', async () => {
    const api = new FakeWorkspaceApi();
    const other = await uploadDemoModel(api, 'other.glb');
    const payload = await api.exportAnnotations(modelId);
    const resolved = payload.annotations.find((pin) => pin.status === 'RESOLVED')!;
    const load = (annotations: AnnotationDomainSnapshot[], target = modelId) =>
      api.importAnnotations(target, { mode: 'FORCE_HASH_MISMATCH', payload: { ...payload, annotations } });

    const added = { ...base, id: 'added' };
    await assert.rejects(load([added, added]), importReasons('DUPLICATE_ANNOTATION_ID'));
    await assert.rejects(load([added, resolved], other.id), importReasons('ANNOTATION_ID_OWNED_BY_OTHER_MODEL'));
    await assert.rejects(load([added, { ...resolved, position: [0, 0, 0] }]), importReasons('SPATIAL_LOCKED_WHEN_RESOLVED'));
    await assert.rejects(load([added, { ...resolved, status: 'ARCHIVED', position: [0, 0, 0] }]), importReasons('SPATIAL_LOCKED_WHEN_RESOLVED'));
    assert.equal((await api.listAnnotations(modelId)).totalCount, 3, 'all or nothing');

    const reopenedAsOpen = await new FakeWorkspaceApi().importAnnotations(modelId, {
      payload: { ...payload, annotations: [{ ...resolved, status: 'OPEN', position: [0, 0, 0] }] },
    });
    assert.deepEqual([reopenedAsOpen.annotations[0]?.status, reopenedAsOpen.annotations[0]?.position], ['OPEN', [0, 0, 0]]);
    const reopened = await load([{ ...resolved, status: 'IN_PROGRESS', position: [0, 0, 0] }]);
    assert.equal(reopened.annotations[0]?.version, resolved.version + 1, 'moving is allowed when the pin is reopened');
    await load([{ ...resolved, position: [0, 0, 0], status: 'ARCHIVED' }]);
    await assert.rejects(load([{ ...resolved, position: [0, 0, 0] }]), importReasons('ANNOTATION_ARCHIVED_IMMUTABLE'));
  });

  it('reports a file without modelMeta or without a payload object instead of crashing', async () => {
    const api = new FakeWorkspaceApi();
    const { modelMeta: _, ...payload } = await api.exportAnnotations(modelId);
    await assert.rejects(api.importAnnotations(modelId, { payload: payload as never }), apiError(409, 'IMPORT_MODEL_HASH_MISMATCH'));
    for (const broken of [null, [], 'text']) {
      await assert.rejects(api.importAnnotations(modelId, { payload: broken as never }), importReasons('INVALID_SCHEMA'));
    }
  });

  it('exports more than 1000 pins', async () => {
    const api = new FakeWorkspaceApi();
    const payload = await api.exportAnnotations(modelId);
    const many = Array.from({ length: 1100 }, (_, index) => ({ ...base, id: `bulk-${index}` }));
    await api.importAnnotations(modelId, { payload: { ...payload, annotations: many } });
    const { annotations } = await api.exportAnnotations(modelId);
    assert.equal(new Set(annotations.map((pin) => pin.id)).size, 1103);
  });

  it('continues after a cursor whose pin was deleted, and includes a change at exactly updatedAfter', async () => {
    const api = new FakeWorkspaceApi();
    const first = await api.listAnnotations(modelId, { limit: 1 });
    assert.equal(first.nextCursor, 'ann-demo-1');
    await api.deleteAnnotation('ann-demo-1');
    const second = await api.listAnnotations(modelId, { limit: 1, cursor: first.nextCursor! });
    assert.deepEqual(second.items.map((pin) => pin.id), ['ann-demo-2']);
    const since = second.items[0]!.updatedAt;
    assert.deepEqual((await api.listAnnotations(modelId, { updatedAfter: since })).items.map((pin) => pin.id), ['ann-demo-2']);
  });
});

describe('Stream C — copying pins to another revision of the model', () => {
  it('CLONE_AS_NEW copies the pins with fresh IDs at version 1, and leaves the source model untouched', async () => {
    const api = new FakeWorkspaceApi();
    const next = await uploadDemoModel(api, 'v2.glb', '2'.repeat(64));
    const payload = await api.exportAnnotations(modelId);
    payload.annotations.push({ ...payload.annotations[2]!, id: 'archived', status: 'ARCHIVED' });
    const before = await api.exportAnnotations(modelId);

    // No hash mismatch, and no error about pins that belong to model A, are archived or are resolved.
    const result = await api.importAnnotations(next.id, { mode: 'CLONE_AS_NEW', payload });
    assert.equal(result.importedCount, 4);
    const oldIds = new Set(payload.annotations.flatMap((pin) => [pin.id, ...pin.comments.map((comment) => comment.id)]));
    const newIds = result.annotations.flatMap((pin) => [pin.id, ...pin.comments.map((comment) => comment.id)]);
    assert.equal(new Set(newIds).size, oldIds.size + 1, 'the archived pin shares its comment with its original');
    assert.ok(newIds.every((id) => !oldIds.has(id)));
    for (const [index, copy] of result.annotations.entries()) {
      const original = payload.annotations[index]!;
      assert.deepEqual([copy.modelId, copy.version, copy.createdAt], [next.id, 1, copy.updatedAt]);
      assert.ok(copy.createdAt! > original.updatedAt);
      for (const key of ['status', 'position', 'normal', 'cameraState', 'meshName', 'authorId'] as const) assert.deepEqual(copy[key], original[key]);
      assert.deepEqual(copy.comments.map((comment) => [comment.content, comment.createdAt, comment.annotationId]),
        original.comments.map((comment) => [comment.content, comment.createdAt, copy.id]));
    }
    assert.equal((await api.listAnnotations(next.id)).totalCount, 4);
    assert.deepEqual((await api.exportAnnotations(modelId)).annotations, before.annotations);

    await api.importAnnotations(modelId, { mode: 'CLONE_AS_NEW', payload: before });
    assert.equal((await api.listAnnotations(modelId)).totalCount, 6, 'on its own model it adds copies too');
  });

  it('CLONE_AS_NEW writes nothing when one pin is invalid or appears twice', async () => {
    const api = new FakeWorkspaceApi();
    const next = await uploadDemoModel(api, 'v2.glb', '2'.repeat(64));
    const payload = await api.exportAnnotations(modelId);
    const [first] = payload.annotations;
    const clone = (annotations: AnnotationDomainSnapshot[]) =>
      api.importAnnotations(next.id, { mode: 'CLONE_AS_NEW', payload: { ...payload, annotations } });
    await assert.rejects(clone([first!, first!]), importReasons('DUPLICATE_ANNOTATION_ID'));
    await assert.rejects(clone([first!, { ...base, id: 'bad', normal: [0, 5, 0] }]), importReasons('INVALID_UNIT_NORMAL_VECTOR'));
    await assert.rejects(clone([first!, { ...base, id: 'bad', status: 'RESOLVED', comments: [] }]), importReasons('MISSING_RESOLUTION_COMMENT'));
    assert.equal((await api.listAnnotations(next.id)).totalCount, 0);
  });

  it('carries over only the open and in-progress pins, and calls no import when there are none or it is cancelled', async () => {
    const api = new FakeWorkspaceApi();
    const next = await uploadDemoModel(api, 'v2.glb', '2'.repeat(64));
    const nothing = { importedCount: 0, idMap: new Map() };
    assert.deepEqual(await carryOverUnfinishedPins(api, modelId, next.id, () => true), nothing);
    assert.equal((await api.listAnnotations(next.id)).totalCount, 0);

    const { importedCount, idMap } = await carryOverUnfinishedPins(api, modelId, next.id);
    assert.equal(importedCount, 2);
    const { items } = await api.listAnnotations(next.id);
    assert.deepEqual(items.map((pin) => pin.status).sort(), ['IN_PROGRESS', 'OPEN']);
    assert.equal((await api.listAnnotations(modelId)).totalCount, 3);

    // Each source pin is mapped to its own copy, and closed pins are not mapped.
    assert.deepEqual([...idMap.keys()].sort(), ['ann-demo-1', 'ann-demo-2']);
    const meshById = new Map(items.map((pin) => [pin.id, pin.meshName]));
    assert.equal(meshById.get(idMap.get('ann-demo-1')!), 'Body_Tower');
    assert.equal(meshById.get(idMap.get('ann-demo-2')!), 'Roof_Wing');

    const empty = await uploadDemoModel(api, 'empty.glb', '3'.repeat(64));
    const importAnnotations = async () => assert.fail('nothing to import');
    assert.deepEqual(await carryOverUnfinishedPins({
      exportAnnotations: (id) => api.exportAnnotations(id), importAnnotations,
    }, empty.id, next.id), nothing);
  });

  it('pairs the chosen source pins with their copies, and leaves out pins that were not carried over', () => {
    const idMap = new Map([['old-1', 'new-1'], ['old-2', 'new-2'], ['old-3', 'new-3']]);
    assert.deepEqual(buildRevisionTargetIds(new Set(['old-3', 'closed-meanwhile', 'old-1']), idMap), {
      addressedAnnotationIds: ['new-3', 'new-1'], sourceAnnotationIds: ['old-3', 'old-1'],
    });
    assert.deepEqual(buildRevisionTargetIds(['gone'], idMap), { addressedAnnotationIds: [], sourceAnnotationIds: [] });
  });
});

const revision = (over: Partial<ModelRevisionSummaryDto> = {}): ModelRevisionSummaryDto => ({
  id: 'rev', modelId, revisionNumber: 2, scope: 'GLOBAL', summary: 'Làm lại lưới.', authorId: 'user-3d-huy',
  authorName: 'Hoàng Đức Huy', addressedAnnotationIds: [], createdAt: '2026-10-25T00:00:00.000Z', ...over,
});

describe('Stream C — model revisions', () => {
  it('the HTTP adapter reads and creates revisions of the encoded model', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    const api = new HttpAnnotationApi('http://api.local', async (url, init) => {
      calls.push({
        url: String(url), method: init?.method ?? 'GET', body: init?.body && JSON.parse(String(init.body)),
        auth: new Headers(init?.headers).get('Authorization'),
      });
      return init?.method === 'POST' ? Response.json(revision(), { status: 201 }) : Response.json({ items: [revision()] });
    });
    api.setAccessToken('token');
    const body: CreateModelRevisionRequestDto = { sourceModelId: 'old', scope: 'GLOBAL', summary: 'Làm lại lưới.' };
    assert.deepEqual(await api.listModelRevisions('model/1'), { items: [revision()] });
    assert.deepEqual(await api.createModelRevision('model/1', body), revision());
    const url = 'http://api.local/api/v1/models/model%2F1/revisions';
    assert.deepEqual(calls, [
      { url, method: 'GET', body: undefined, auth: 'Bearer token' },
      { url, method: 'POST', body, auth: 'Bearer token' },
    ]);
  });

  it('the demo API creates GLOBAL, one-pin and many-pin revisions, numbers them and lists the newest first', async () => {
    const api = new FakeWorkspaceApi();
    const next = await uploadDemoModel(api, 'v2.glb', '2'.repeat(64));
    assert.deepEqual(await api.listModelRevisions(next.id), { items: [] });
    const { idMap } = await carryOverUnfinishedPins(api, modelId, next.id);

    const global = await api.createModelRevision(next.id, {
      sourceModelId: modelId, scope: 'GLOBAL', summary: '  Làm lại lưới.  ', addressedAnnotationIds: ['ignored'],
    });
    assert.deepEqual([global.modelId, global.sourceModelId, global.revisionNumber, global.summary, global.authorName, global.addressedAnnotationIds],
      [next.id, modelId, 2, 'Làm lại lưới.', 'Hồ Trọng Hiếu', []], 'a derived model starts at Rev #2');
    assert.ok(!('sourceAnnotationIds' in global));

    const onePin = buildRevisionTargetIds(['ann-demo-1'], idMap);
    const single = await api.createModelRevision(next.id, { sourceModelId: modelId, scope: 'ANNOTATIONS', summary: 'Sửa khe.', ...onePin });
    assert.deepEqual([single.revisionNumber, single.addressedAnnotationIds, single.sourceAnnotationIds], [3, [idMap.get('ann-demo-1')], ['ann-demo-1']]);

    // Repeated pins count once, and the pairs still match by index.
    const many = buildRevisionTargetIds(['ann-demo-2', 'ann-demo-2', 'ann-demo-1'], idMap);
    const multi = await api.createModelRevision(next.id, { scope: 'ANNOTATIONS', summary: 'Sửa cả hai.', ...many });
    assert.equal(multi.revisionNumber, 4);
    assert.deepEqual(multi.addressedAnnotationIds, [idMap.get('ann-demo-2'), idMap.get('ann-demo-1')]);
    assert.deepEqual(multi.sourceAnnotationIds, ['ann-demo-2', 'ann-demo-1']);

    assert.deepEqual((await api.listModelRevisions(next.id)).items, [multi, single, global]);
    assert.deepEqual((await api.listModelRevisions(modelId)).items, []);
    const third = await uploadDemoModel(api, 'v3.glb', '3'.repeat(64));
    assert.equal((await api.createModelRevision(third.id, { sourceModelId: next.id, scope: 'GLOBAL', summary: 'v3' })).revisionNumber, 5);
    assert.equal((await api.createModelRevision(modelId, { scope: 'GLOBAL', summary: 'v1' })).revisionNumber, 1);
  });

  it('the demo API refuses the revisions that the backend refuses, and stores none of them', async () => {
    const api = new FakeWorkspaceApi();
    const create = (over: Partial<CreateModelRevisionRequestDto>, id = modelId) =>
      api.createModelRevision(id, { scope: 'ANNOTATIONS', summary: 'Sửa khe.', addressedAnnotationIds: ['ann-demo-1'], ...over });
    await api.patchAnnotation('ann-demo-3', { expectedVersion: 3, status: 'ARCHIVED' });
    const other = await uploadDemoModel(api, 'other.glb', '4'.repeat(64));

    await assert.rejects(api.listModelRevisions('nope'), apiError(404, 'MODEL_NOT_FOUND'));
    await assert.rejects(create({}, 'nope'), apiError(404, 'MODEL_NOT_FOUND'));
    await assert.rejects(create({ sourceModelId: 'nope' }), apiError(404, 'MODEL_NOT_FOUND'));
    for (const invalid of [
      { summary: '   ' }, { summary: 'x'.repeat(MAX_MODEL_REVISION_SUMMARY_LENGTH + 1) }, { scope: 'PIN' as 'GLOBAL' },
      { addressedAnnotationIds: [] }, { addressedAnnotationIds: undefined }, { sourceAnnotationIds: ['ann-demo-1', 'ann-demo-2'] },
    ]) await assert.rejects(create(invalid), apiError(400, 'VALIDATION_FAILED'), JSON.stringify(invalid));
    await assert.rejects(create({ addressedAnnotationIds: ['ann-demo-1', 'gone'] }), apiError(422, 'VALIDATION_FAILED'));
    await assert.rejects(create({}, other.id), apiError(422, 'VALIDATION_FAILED'), 'a pin of another model');
    await assert.rejects(create({ sourceAnnotationIds: ['gone'] }), apiError(422, 'VALIDATION_FAILED'));
    await assert.rejects(create({ addressedAnnotationIds: ['ann-demo-1', 'ann-demo-3'] }), apiError(422, 'ANNOTATION_ARCHIVED_IMMUTABLE'));
    assert.deepEqual(await api.listModelRevisions(modelId), { items: [] });

    const longest = 'x'.repeat(MAX_MODEL_REVISION_SUMMARY_LENGTH);
    assert.equal((await create({ summary: ` ${longest} ` })).summary, longest);
  });

  it('the pin list marks the newest targeted revision, never a GLOBAL one or an archived pin', () => {
    const revisions = [
      revision({ id: 'global', revisionNumber: 4 }),
      revision({ id: 'new', revisionNumber: 3, scope: 'ANNOTATIONS', addressedAnnotationIds: [base.id, 'x'] }),
      revision({ id: 'old', revisionNumber: 2, scope: 'ANNOTATIONS', addressedAnnotationIds: [base.id] }),
    ];
    assert.equal(latestTargetedRevision(revisions, base)?.id, 'new');
    assert.equal(latestTargetedRevision(revisions, { ...base, id: 'other' }), undefined);
    assert.equal(latestTargetedRevision(revisions, { ...base, status: 'ARCHIVED' }), undefined);
    assert.deepEqual(revisions.map(revisionScopeLabel), ['Cập nhật chung', 'Cập nhật cho 2 góp ý', 'Cập nhật cho góp ý này']);
  });

  it('the notice after an upload names the revision, its scope and the carried-over pins', () => {
    const targeted = (count: number) => revision({ scope: 'ANNOTATIONS', addressedAnnotationIds: Array.from({ length: count }, (_, i) => `p${i}`) });
    assert.equal(revisionNotice(revision(), 0), 'Rev #2 đã sẵn sàng: cập nhật chung (Global).');
    assert.equal(revisionNotice(revision(), 5), 'Rev #2 đã sẵn sàng: cập nhật chung (Global). Đã chuyển tiếp 5 pin chưa đóng.');
    assert.equal(revisionNotice(targeted(1), 5), 'Rev #2 đã sẵn sàng: cập nhật cho 1 góp ý. Đã chuyển tiếp 5 pin chưa đóng.');
    assert.equal(revisionNotice(targeted(3), 5), 'Rev #2 đã sẵn sàng: cập nhật cho 3 góp ý. Đã chuyển tiếp 5 pin chưa đóng.');
  });
});

describe('Stream C — resizing the sidebar and the pin details', () => {
  const { min, max, initial } = sidebarWidthLimits;

  it('keeps the sidebar width between its limits', () => {
    assert.deepEqual([min, max, initial], [340, 680, 448]);
    assert.deepEqual([100, 500.4, 900].map((width) => clampSize(width, min, max)), [340, 500, 680]);
  });

  it('keeps 120px for the pin list, and at least 180px for the details even without room', () => {
    assert.deepEqual(detailsHeightLimits(1000, 130), { min: 180, max: 750, initial: 560 });
    assert.deepEqual(detailsHeightLimits(600, 130), { min: 180, max: 350, initial: 336 });
    assert.deepEqual(detailsHeightLimits(300, 130), { min: 180, max: 180, initial: 180 });
    assert.deepEqual(detailsHeightLimits(0, 0), { min: 180, max: 180, initial: 180 });
  });

  it('the size button knows whether the details are already tall', () => {
    const limits = detailsHeightLimits(1000, 130);
    assert.deepEqual([null, 300, 560, limits.max].map((height) => isTallDetails(height, limits)), [false, false, false, true]);
  });

  it('arrows move the splitter by 24px in the direction they point, Home/End go to the limits, Enter and 0 reset', () => {
    const press = (key: string, axis: 'width' | 'height', size = 448, modifiers = {}) =>
      resizeByKey({ key, altKey: false, ctrlKey: false, metaKey: false, ...modifiers }, axis, size, min, max);
    assert.deepEqual(['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', '0'].map((key) => press(key, 'width')), [472, 424, 340, 680, 'reset', 'reset']);
    assert.deepEqual(['ArrowUp', 'ArrowDown'].map((key) => press(key, 'height')), [472, 424]);
    assert.deepEqual([press('ArrowLeft', 'width', 670), press('ArrowRight', 'width', 350)], [680, 340]);
    for (const key of ['ArrowUp', 'ArrowDown', 'b', 'Tab']) assert.equal(press(key, 'width'), undefined);
    assert.equal(press('ArrowLeft', 'height'), undefined);
    assert.equal(press('0', 'width', 448, { ctrlKey: true }), undefined, 'browser zoom');
  });
});

describe('Stream C — reading an import file', () => {
  const file = { schemaVersion: '1.0', exportedAt: base.updatedAt, modelMeta: { name: 'm', fileHash: 'h' }, annotations: [base] };

  it('refuses text that is not an export file with a readable message', () => {
    assert.throws(() => parseImportFile('<html>'), /không phải JSON/);
    for (const value of [null, [], 3, 'x', {}, { ...file, modelMeta: undefined }, { ...file, schemaVersion: '2.0' }]) {
      assert.throws(() => parseImportFile(JSON.stringify(value)), /không đúng cấu trúc ExportFileV1/);
    }
  });

  it('returns the payload, or the pins that are wrong', () => {
    assert.equal(parseImportFile(JSON.stringify(file)).payload?.annotations[0]?.id, base.id);
    const { itemErrors } = parseImportFile(JSON.stringify({ ...file, annotations: [base, { ...base, normal: [0, 2, 0] }] }));
    assert.deepEqual(itemErrors?.map((item) => item.index), [1]);
  });

  it('numbers pins from 1 and never shows "Dòng 0"', () => {
    assert.equal(importErrorText({ index: 0, message: 'sai' }), 'Dòng 1: sai');
    assert.equal(importErrorText({ index: -1, message: 'sai' }), 'Lỗi cấu trúc: sai');
  });
});

describe('Stream C — cancelling an upload', () => {
  it('aborts the PUT request, rejects with AbortError and never confirms', async (t) => {
    const requests: FakeXhr[] = [];
    class FakeXhr {
      upload = {};
      aborted = false;
      onloadend?: () => void;
      constructor() { requests.push(this); }
      open() {}
      setRequestHeader() {}
      send() {}
      abort() { this.aborted = true; this.onloadend?.(); }
    }
    const original = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = FakeXhr as never;
    t.after(() => { globalThis.XMLHttpRequest = original; });

    const api = new FakeWorkspaceApi();
    const confirm = t.mock.method(api, 'confirmUpload');
    const cancel = new AbortController();
    const uploading = new ModelUploadService(api, uploadBinaryWithProgress, async () => 'hash')
      .upload(new File(['x'], 'big.glb'), () => {}, cancel.signal);
    const rejected = assert.rejects(uploading, { name: 'AbortError' });
    while (requests.length === 0) await new Promise((resolve) => setImmediate(resolve));
    cancel.abort();
    await rejected;
    assert.equal(requests[0]!.aborted, true);
    assert.equal(confirm.mock.callCount(), 0);

    await assert.rejects(uploadBinaryWithProgress('u', new File(['x'], 'a.glb'), () => {}, cancel.signal), { name: 'AbortError' });
    assert.equal(requests.length, 1, 'no request for a signal that is already aborted');
  });
});

type Page = Awaited<ReturnType<FakeWorkspaceApi['listAnnotations']>>;
const page = (items: AnnotationDomainSnapshot[], nextCursor: string | null = null, serverTime = base.updatedAt): Page =>
  ({ items, nextCursor, totalCount: items.length, serverTime });
const pinAt = (id: string, version = 1) => ({ ...base, id, version });

describe('Stream C — loading many pins', () => {
  it('shows each page as it arrives and does not restore a pin deleted while a page was on its way', async () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const removedIds = new Set<string>();
    const limits: Array<number | undefined> = [];
    const shown: string[][] = [];
    await loadModelAnnotations({
      api: {
        async listAnnotations(_model, query = {}) {
          limits.push(query.limit);
          shown.push(store.getAnnotations().map((pin) => pin.id));
          if (!query.cursor) return page([pinAt('a'), pinAt('b')], 'b');
          store.removeAnnotation('c');
          removedIds.add('c');
          return page([pinAt('c'), pinAt('d')]);
        },
      },
      store, modelId, removedIds, isCancelled: () => false,
    });
    assert.deepEqual(limits, [200, 200]);
    assert.deepEqual(shown, [[], ['a', 'b']]);
    assert.deepEqual(store.getAnnotations().map((pin) => pin.id), ['a', 'b', 'd']);
  });

  it('a cancelled load adds nothing more', async () => {
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    let calls = 0;
    await loadModelAnnotations({
      api: { async listAnnotations() { calls += 1; return page([pinAt(`p${calls}`)], `p${calls}`); } },
      store, modelId, removedIds: new Set(), isCancelled: () => calls === 2,
    });
    assert.equal(calls, 2);
    assert.deepEqual(store.getAnnotations().map((pin) => pin.id), ['p1']);
  });
});

describe('Stream C — realtime catch-up', () => {
  function setUp(listAnnotations: WorkspaceApiPort['listAnnotations']) {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const socket: SocketLike = {
      connected: false, on(event, handler) { handlers.set(event, handler); }, off() {}, emit() {},
    };
    const store = new AnnotationWorkspaceStore(new FakeViewportBridge());
    const api = new FakeWorkspaceApi();
    api.listAnnotations = listAnnotations;
    const deleted: string[] = [];
    const adapter = new SocketRealtimeAdapter(socket, modelId, store, api, undefined, undefined, (id) => deleted.push(id));
    adapter.start();
    return { adapter, store, deleted, emit: (event: { type: string; [key: string]: unknown }) => handlers.get(event.type)!({ modelId, ...event }) };
  }

  it('runs once more when a comment arrives during a catch-up that already read past it', async () => {
    const firstPage = Promise.withResolvers<Page>();
    let calls = 0;
    const { adapter, store, emit } = setUp(async () => {
      calls += 1;
      return calls === 1 ? firstPage.promise : page([pinAt('a', 2)]);
    });
    const syncing = adapter.catchUp();
    emit({ type: 'comment:created', annotationId: 'a', previousVersion: 1, annotationVersion: 2 });
    emit({ type: 'comment:created', annotationId: 'a', previousVersion: 1, annotationVersion: 2 });
    firstPage.resolve(page([pinAt('a', 1)]));
    await syncing;
    assert.equal(calls, 2, 'requests made during one pass share the next pass');
    assert.equal(store.getAnnotations()[0]?.version, 2);
  });

  it('a request made during a failing catch-up is still served', async () => {
    const firstPage = Promise.withResolvers<Page>();
    let calls = 0;
    const { adapter, store } = setUp(async () => {
      calls += 1;
      return calls === 1 ? firstPage.promise : page([pinAt('a')]);
    });
    const syncing = adapter.catchUp();
    void adapter.catchUp();
    firstPage.reject(new Error('network'));
    await syncing;
    assert.equal(store.getAnnotations().length, 1);
  });

  it('continues from the server time of the first page, not the last', async () => {
    const since: Array<string | undefined> = [];
    const { adapter } = setUp(async (_model, query = {}) => {
      since.push(query.updatedAfter);
      return query.cursor ? page([], null, '2026-01-01T00:00:09.000Z') : page([pinAt('a')], 'a', '2026-01-01T00:00:01.000Z');
    });
    await adapter.catchUp();
    assert.equal(adapter.getLastSyncIso(), '2026-01-01T00:00:01.000Z');
    await adapter.catchUp();
    assert.equal(since[2], '2026-01-01T00:00:01.000Z');
  });

  it('reports a deletion and does not restore the pin from a page read before it', async () => {
    const pending = Promise.withResolvers<Page>();
    const { adapter, store, deleted, emit } = setUp(() => pending.promise);
    const syncing = adapter.catchUp();
    emit({ type: 'annotation:deleted', annotationId: 'gone' });
    pending.resolve(page([pinAt('gone'), pinAt('kept')]));
    await syncing;
    assert.deepEqual(store.getAnnotations().map((pin) => pin.id), ['kept']);
    assert.deepEqual(deleted, ['gone']);
  });
});

describe('Stream C — HTTP errors', () => {
  it('turns an HTML gateway page and an unreadable success into a clean ApiClientError', async () => {
    const answer = (status: number, body: string) =>
      new HttpAnnotationApi('http://api.local', async () => new Response(body, { status })).listAnnotations(modelId);
    for (const status of [502, 504]) {
      await assert.rejects(answer(status, '<html>Bad gateway</html>'), (error: unknown) => {
        apiError(status, 'INTERNAL_SERVER_ERROR')(error);
        assert.match((error as Error).message, new RegExp(`HTTP ${status}`));
        return true;
      });
    }
    await assert.rejects(answer(404, ''), apiError(404, 'NOT_FOUND'));
    await assert.rejects(answer(500, 'null'), apiError(500, 'INTERNAL_SERVER_ERROR'));
    await assert.rejects(answer(200, '<html>'), apiError(200, 'INTERNAL_SERVER_ERROR'));
  });

  it('reports a 401 only for a request of the signed-in session, not for a wrong password', async () => {
    const api = new HttpAnnotationApi('http://api.local', async () =>
      Response.json({ errorCode: 'UNAUTHORIZED', message: 'no' }, { status: 401 }));
    let expired = 0;
    api.onUnauthorized = () => { expired += 1; };
    await assert.rejects(api.login({ email: 'a@b.c', password: 'wrong' }), apiError(401, 'UNAUTHORIZED'));
    assert.equal(expired, 0);
    api.setAccessToken('expired');
    await assert.rejects(api.patchAnnotation(base.id, { expectedVersion: 1 }), apiError(401, 'UNAUTHORIZED'));
    assert.equal(expired, 1);
  });
});

describe('Stream C — workspace markup', async () => {
  // Node cannot load .tsx or .css, so Vite compiles the component as it does for the browser.
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), appType: 'custom', logLevel: 'error',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
  });
  after(() => vite.close());
  const { CollaborationWorkspace, RevisionHistory } = await vite.ssrLoadModule('/src/features/annotations/CollaborationWorkspace.tsx');

  function render(authorId: string, api: WorkspaceApiPort = new FakeWorkspaceApi()): string {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    store.upsertSnapshot({ ...base, authorId });
    store.selectAnnotation(base.id, false);
    return renderToStaticMarkup(createElement(CollaborationWorkspace, { api, store, bridge, modelId, mode: 'demo' }));
  }
  const deleteButton = (html: string) => html.match(/<button[^>]*class="danger-button"[^>]*>.*?<\/button>/)?.[0] ?? '';

  it('"Xóa pin" is enabled for the author, and disabled with the reason for anyone else', () => {
    const own = deleteButton(render('user-ui-hieu'));
    assert.match(own, /<svg[^>]*aria-hidden="true".*Xóa pin/);
    assert.doesNotMatch(own, /disabled/);

    const html = render('someone-else');
    const blocked = deleteButton(html);
    assert.match(blocked, /disabled=""/);
    assert.match(blocked, /title="Bạn không có quyền xóa pin này\."/);
    const reasonId = blocked.match(/aria-describedby="([^"]+)"/)![1]!;
    assert.ok(html.includes(`<span class="sr-only" id="${reasonId}">Bạn không có quyền xóa pin này.</span>`));
  });

  it('there is no delete button when the API cannot delete, and no model switcher for one model', () => {
    const api = new FakeWorkspaceApi() as WorkspaceApiPort;
    api.deleteAnnotation = undefined;
    const html = render('user-ui-hieu', api);
    assert.equal(deleteButton(html), '');
    assert.doesNotMatch(html, /Chọn mô hình 3D/);
    assert.match(html, /<strong>turbine_housing_v1\.glb<\/strong>/);
  });

  it('the details heading shows the version of the selected pin, and MỚI while a new pin is being written', () => {
    const bridge = new FakeViewportBridge();
    const store = new AnnotationWorkspaceStore(bridge);
    store.upsertSnapshot(base);
    store.selectAnnotation(base.id, false);
    const heading = () => renderToStaticMarkup(createElement(CollaborationWorkspace, {
      api: new FakeWorkspaceApi(), store, bridge, modelId, mode: 'demo',
    })).match(/<h3>Chi tiết pin<\/h3><span>(.*?)<\/span>/)?.[1];
    assert.equal(heading(), 'v4');
    bridge.emitSurfacePick({ position: [2, 0, 1], normal: [0, 1, 0], cameraState: base.cameraState });
    assert.equal(heading(), 'MỚI');
    store.clearPendingPick();
    assert.equal(heading(), 'v4');
    store.selectAnnotation(null, false);
    assert.equal(heading(), '—');
  });

  it('both splitters are focusable separators with a name, a value and limits', () => {
    const html = render('user-ui-hieu');
    const handles = html.match(/<div[^>]*role="separator"[^>]*>/g) ?? [];
    assert.equal(handles.length, 2);
    const [width, height] = handles;
    for (const part of ['aria-orientation="vertical"', 'aria-label="Thay đổi chiều rộng thanh Annotations"', 'aria-valuenow="448"', 'aria-valuemin="340"', 'aria-valuemax="680"', 'tabindex="0"']) {
      assert.ok(width!.includes(part), part);
    }
    for (const part of ['aria-orientation="horizontal"', 'aria-label="Thay đổi chiều cao phần chi tiết pin"', 'aria-valuenow=', 'aria-valuemin="180"', 'aria-valuemax=', 'tabindex="0"']) {
      assert.ok(height!.includes(part), part);
    }
  });

  it('the details start open, with a button that hides them', () => {
    const html = render('user-ui-hieu');
    const toggle = html.match(/<button[^>]*aria-controls="pin-details-body"[^>]*>.*?<\/button>/)![0];
    assert.match(toggle, /aria-expanded="true".*Ẩn<\/button>/);
    assert.match(html, /<div id="pin-details-body" class="details-body">/, 'not hidden');
    assert.match(html, /<div class="details-scroll">.*<\/div><form class="comment-form"/, 'the comment form is outside the scrolled part');
  });

  it('the revision history of a pin shows GLOBAL and its own revisions, and nothing for other or archived pins', () => {
    const revisions = [
      revision({ id: 'global', revisionNumber: 4 }),
      revision({ id: 'own', revisionNumber: 3, scope: 'ANNOTATIONS', addressedAnnotationIds: [base.id], summary: '<b>Sửa khe</b>' }),
      revision({ id: 'other', revisionNumber: 2, scope: 'ANNOTATIONS', addressedAnnotationIds: ['other'] }),
    ];
    const history = (pin: AnnotationDomainSnapshot) =>
      renderToStaticMarkup(createElement(RevisionHistory, { revisions: filterRevisionsForAnnotation(revisions, pin) }));
    const html = history(base);
    assert.match(html, /^<section class="revision-history" aria-label="Lịch sử cập nhật mô hình">/);
    assert.deepEqual([...html.matchAll(/data-revision-scope="(\w+)"/g)].map((match) => match[1]), ['GLOBAL', 'ANNOTATIONS']);
    assert.match(html, /Cập nhật chung.*Rev #4.*Cập nhật cho góp ý này.*Rev #3.*&lt;b&gt;Sửa khe.*bởi Hoàng Đức Huy/s);
    assert.equal(history({ ...base, status: 'ARCHIVED' }), '');
    assert.doesNotMatch(render('user-ui-hieu'), /revision-history|revision-chip/, 'nothing before revisions are loaded');
  });

  it('the status filter is one row of buttons, with every status count and "Tất cả" pressed first', () => {
    const html = render('user-ui-hieu');
    assert.doesNotMatch(html, /<select/);
    const pills = html.match(/<button[^>]*class="filter-pill"[^>]*>/g)!;
    assert.deepEqual(pills.map((pill) => [pill.match(/aria-label="([^"]*)"/)![1], pill.includes('aria-pressed="true"')]), [
      ['Tất cả: 1 pin', true], ['Đang mở: 0 pin', false], ['Đang xử lý: 1 pin', false], ['Đã giải quyết: 0 pin', false], ['Lưu trữ: 0 pin', false],
    ]);
  });
});

describe('Stream C — keyboard focus in dialogs', () => {
  it('Tab wraps at both ends, and comes back when focus is on nothing that can be used', () => {
    const controls = ['close', 'cancel', 'confirm'];
    assert.equal(trappedFocusTarget(controls, 'confirm', false), 'close');
    assert.equal(trappedFocusTarget(controls, 'close', true), 'confirm');
    assert.equal(trappedFocusTarget(controls, 'cancel', false), undefined);
    assert.equal(trappedFocusTarget(controls, 'cancel', true), undefined);
    for (const outside of ['page text', null]) {
      assert.equal(trappedFocusTarget(controls, outside, false), 'close');
      assert.equal(trappedFocusTarget(controls, outside, true), 'confirm');
    }
    assert.equal(trappedFocusTarget([], null, false), undefined);
  });
});
