import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeCameraFraming } from '../src/viewport/camera-framing.ts';
import {
  classifyLoadError,
  initialModelLoadState,
  modelLoadReducer,
  type ModelLoadEvent,
  type ModelLoadState,
} from '../src/viewport/model-load-state.ts';

const URL_A = 'https://minio.local/models/a.glb?X-Amz-Expires=900';
const URL_B = 'https://minio.local/models/b.glb?X-Amz-Expires=900';
const BOX = { min: [-1, 0, -2] as [number, number, number], max: [1, 3, 2] as [number, number, number] };

function run(...events: ModelLoadEvent[]): ModelLoadState {
  return events.reduce(modelLoadReducer, initialModelLoadState);
}

describe('[B5] ModelLoadState: IDLE -> LOADING (progressPercent) -> READY | ERROR (issue #15)', () => {
  it('B5-1 starts IDLE (no URL yet)', () => {
    assert.deepEqual(initialModelLoadState, { status: 'IDLE' });
  });

  it('B5-2 START moves to LOADING with loadedBytes 0, unknown totalBytes and progressPercent 0', () => {
    assert.deepEqual(run({ type: 'START', loadId: 1, url: URL_A }), {
      status: 'LOADING',
      loadId: 1,
      url: URL_A,
      loadedBytes: 0,
      totalBytes: null,
      progressPercent: 0,
    });
  });

  it('B5-3 progressPercent = floor(loadedBytes / totalBytes * 100), from 0 to 100', () => {
    const start: ModelLoadEvent = { type: 'START', loadId: 1, url: URL_A };
    const at = (loadedBytes: number, totalBytes: number) =>
      run(start, { type: 'PROGRESS', loadId: 1, loadedBytes, totalBytes }) as Extract<ModelLoadState, { status: 'LOADING' }>;
    assert.equal(at(0, 1000).progressPercent, 0);
    assert.equal(at(250, 1000).progressPercent, 25);
    assert.equal(at(1, 3).progressPercent, 33);
    assert.equal(at(999, 1000).progressPercent, 99);
    assert.equal(at(1000, 1000).progressPercent, 100);
    assert.equal(at(1200, 1000).progressPercent, 100, 'never above 100');
    assert.equal(at(250, 1000).loadedBytes, 250);
    assert.equal(at(250, 1000).totalBytes, 1000);
  });

  it('B5-4 progressPercent never goes backwards, and stays put while the size is unknown', () => {
    const s = run(
      { type: 'START', loadId: 1, url: URL_A },
      { type: 'PROGRESS', loadId: 1, loadedBytes: 500, totalBytes: 1000 },
      { type: 'PROGRESS', loadId: 1, loadedBytes: 400, totalBytes: 1000 },
    );
    assert.equal(s.status === 'LOADING' && s.progressPercent, 50);
    const unknown = run({ type: 'START', loadId: 1, url: URL_A }, { type: 'PROGRESS', loadId: 1, loadedBytes: 700, totalBytes: 0 });
    assert.deepEqual(unknown, { status: 'LOADING', loadId: 1, url: URL_A, loadedBytes: 700, totalBytes: null, progressPercent: 0 });
  });

  it('B5-5 LOADED moves to READY with the boundingBox that B1 framing uses', () => {
    const s = run(
      { type: 'START', loadId: 1, url: URL_A },
      { type: 'PROGRESS', loadId: 1, loadedBytes: 1000, totalBytes: 1000 },
      { type: 'LOADED', loadId: 1, boundingBox: BOX },
    );
    assert.deepEqual(s, { status: 'READY', loadId: 1, url: URL_A, boundingBox: BOX });
    assert.ok(s.status === 'READY' && computeCameraFraming(s.boundingBox).radius > 0);
  });

  it('B5-6 FAILED moves to ERROR with the reasonCode', () => {
    const s = run({ type: 'START', loadId: 1, url: URL_A }, { type: 'FAILED', loadId: 1, reasonCode: 'URL_EXPIRED', message: 'x' });
    assert.deepEqual(s, { status: 'ERROR', loadId: 1, url: URL_A, reasonCode: 'URL_EXPIRED', message: 'x' });
  });

  it('B5-7 an HTTP 403 from the presigned URL is URL_EXPIRED', () => {
    assert.equal(classifyLoadError({ status: 403 }).reasonCode, 'URL_EXPIRED');
    assert.equal(classifyLoadError({ status: 403, body: '<Error><Code>AccessDenied</Code></Error>' }).reasonCode, 'URL_EXPIRED');
  });

  it('B5-8 network failures and other HTTP statuses are NETWORK_ERROR; a file that cannot be decoded is CORRUPT_GLB', () => {
    assert.equal(classifyLoadError(new TypeError('fetch failed')).reasonCode, 'NETWORK_ERROR');
    assert.equal(classifyLoadError({ status: 404 }).reasonCode, 'NETWORK_ERROR');
    assert.equal(classifyLoadError({ status: 500 }).reasonCode, 'NETWORK_ERROR');
    assert.equal(classifyLoadError({ status: 402 }).reasonCode, 'NETWORK_ERROR');
    assert.equal(classifyLoadError(new Error('THREE.GLTFLoader: Unsupported asset.')).reasonCode, 'CORRUPT_GLB');
    assert.equal(classifyLoadError(new SyntaxError('Unexpected token')).reasonCode, 'CORRUPT_GLB');
  });

  it('B5-9 events from an older load are ignored after the URL changed', () => {
    const s = run(
      { type: 'START', loadId: 1, url: URL_A },
      { type: 'START', loadId: 2, url: URL_B },
      { type: 'PROGRESS', loadId: 1, loadedBytes: 900, totalBytes: 1000 },
      { type: 'LOADED', loadId: 1, boundingBox: BOX },
      { type: 'FAILED', loadId: 1, reasonCode: 'NETWORK_ERROR', message: 'x' },
    );
    assert.deepEqual(s, { status: 'LOADING', loadId: 2, url: URL_B, loadedBytes: 0, totalBytes: null, progressPercent: 0 });
  });

  it('B5-10 only a LOADING state reacts to PROGRESS / LOADED / FAILED; RESET returns to IDLE', () => {
    assert.deepEqual(run({ type: 'LOADED', loadId: 0, boundingBox: BOX }), { status: 'IDLE' });
    const ready = run({ type: 'START', loadId: 1, url: URL_A }, { type: 'LOADED', loadId: 1, boundingBox: BOX });
    assert.equal(modelLoadReducer(ready, { type: 'FAILED', loadId: 1, reasonCode: 'NETWORK_ERROR', message: 'x' }), ready);
    assert.deepEqual(modelLoadReducer(ready, { type: 'RESET' }), { status: 'IDLE' });
  });
});
