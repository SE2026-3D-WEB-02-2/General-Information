import type { BoundsLike } from './camera-framing.ts';

/** Issue #15: the only three error reasons a model load can end with. */
export type ModelLoadReasonCode = 'URL_EXPIRED' | 'CORRUPT_GLB' | 'NETWORK_ERROR';

/** Issue #15 state machine: IDLE -> LOADING (progressPercent) -> READY | ERROR. */
export type ModelLoadState =
  | { status: 'IDLE' }
  | {
      status: 'LOADING';
      loadId: number;
      url: string;
      loadedBytes: number;
      /** null while the server has not sent a Content-Length. */
      totalBytes: number | null;
      /** 0..100, floor(loadedBytes / totalBytes * 100); stays at its last value while totalBytes is unknown. */
      progressPercent: number;
    }
  | { status: 'READY'; loadId: number; url: string; boundingBox: BoundsLike }
  | { status: 'ERROR'; loadId: number; url: string; reasonCode: ModelLoadReasonCode; message: string };

export type ModelLoadEvent =
  | { type: 'START'; loadId: number; url: string }
  | { type: 'PROGRESS'; loadId: number; loadedBytes: number; totalBytes: number }
  | { type: 'LOADED'; loadId: number; boundingBox: BoundsLike }
  | { type: 'FAILED'; loadId: number; reasonCode: ModelLoadReasonCode; message: string }
  | { type: 'RESET' };

export const initialModelLoadState: ModelLoadState = { status: 'IDLE' };

export function modelLoadReducer(state: ModelLoadState, event: ModelLoadEvent): ModelLoadState {
  if (event.type === 'RESET') return initialModelLoadState;
  if (event.type === 'START') {
    return { status: 'LOADING', loadId: event.loadId, url: event.url, loadedBytes: 0, totalBytes: null, progressPercent: 0 };
  }
  // Only the current download may move the state; events from a superseded load are dropped.
  if (state.status !== 'LOADING' || event.loadId !== state.loadId) return state;

  switch (event.type) {
    case 'PROGRESS': {
      const loadedBytes = Math.max(state.loadedBytes, event.loadedBytes);
      if (!(event.totalBytes > 0)) return { ...state, loadedBytes, totalBytes: null };
      const percent = Math.min(100, Math.max(0, Math.floor((event.loadedBytes / event.totalBytes) * 100)));
      return { ...state, loadedBytes, totalBytes: event.totalBytes, progressPercent: Math.max(state.progressPercent, percent) };
    }
    case 'LOADED':
      return { status: 'READY', loadId: state.loadId, url: state.url, boundingBox: event.boundingBox };
    case 'FAILED':
      return { status: 'ERROR', loadId: state.loadId, url: state.url, reasonCode: event.reasonCode, message: event.message };
  }
}

/** HTTP failure while fetching the model file (thrown by loadGltfModel). */
export interface HttpFailure {
  status: number;
  body?: string;
}

function isHttpFailure(e: unknown): e is HttpFailure {
  return typeof e === 'object' && e !== null && typeof (e as HttpFailure).status === 'number';
}

/**
 * Maps a load failure to one of the three reason codes of issue #15.
 * - HTTP 403 from the presigned URL: URL_EXPIRED (the UI asks the API for a fresh downloadUrl).
 * - Any other HTTP status, or fetch failing to reach the server (TypeError): NETWORK_ERROR.
 * - Everything else happens while parsing/decoding the downloaded bytes: CORRUPT_GLB.
 */
export function classifyLoadError(failure: unknown): { reasonCode: ModelLoadReasonCode; message: string } {
  if (isHttpFailure(failure)) {
    if (failure.status === 403) return { reasonCode: 'URL_EXPIRED', message: 'Đường dẫn tải model đã hết hạn (HTTP 403).' };
    return { reasonCode: 'NETWORK_ERROR', message: `Tải model thất bại (HTTP ${failure.status}).` };
  }
  if (failure instanceof TypeError) return { reasonCode: 'NETWORK_ERROR', message: 'Lỗi mạng khi tải model.' };
  const detail = failure instanceof Error ? failure.message : String(failure);
  return { reasonCode: 'CORRUPT_GLB', message: `File model hỏng hoặc không giải nén được: ${detail}` };
}
