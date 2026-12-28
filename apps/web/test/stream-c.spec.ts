import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AnnotationDomainSnapshot, RoomJoinAck, RoomJoinPayload, ServerRealtimeEvent } from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../src/app/annotation-store.ts';
import { FakeWorkspaceApi } from '../src/adapters/fake-workspace-api.ts';
import { ApiClientError, HttpAnnotationApi } from '../src/adapters/http-annotation-api.ts';
import { createModelDownloadFetch } from '../src/adapters/model-download.ts';
import { ModelUploadService } from '../src/adapters/model-upload.ts';
import { SocketRealtimeAdapter, type SocketLike } from '../src/adapters/socket-realtime-adapter.ts';
import { AnnotationThreadPanelController } from '../src/features/annotations/AnnotationThreadController.ts';
import { fetchLatestAnnotation } from '../src/features/annotations/latest-annotation.ts';
import {
  annotationListMessage, avatarTone, computeFloatingCardPosition, countAnnotationsByStatus, initials, matchesAnnotationQuery,
  nextVisibleAnnotationId, shortDisplayName, workspaceShortcut,
} from '../src/features/annotations/annotation-view.ts';
import { FakeViewportBridge } from '../src/viewport/FakeViewportBridge.ts';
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
    const previous = payload.annotations.at(-1)!;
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
  const margin = { top: 64, bottom: 68, side: 18 };
  const place = (x: number, y: number) => computeFloatingCardPosition({ x, y }, container, card, margin);

  it('places the card 18px to the right of the pin, centred on it', () => {
    assert.deepEqual(place(300, 350), { left: 318, top: 225, placement: 'right' });
  });

  it('flips to the left when the right side has no room', () => {
    assert.deepEqual(place(900, 350), { left: 900 - 18 - 320, top: 225, placement: 'left' });
  });

  it('keeps the card clear of the top bar and the footer', () => {
    assert.deepEqual(place(300, 5), { left: 318, top: 64, placement: 'right' });
    assert.deepEqual(place(300, 695), { left: 318, top: 700 - 250 - 68, placement: 'right' });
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
        assert.ok(top >= 64 && top <= 700 - 250 - 68, `top at ${x},${y}`);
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
