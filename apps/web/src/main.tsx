import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { io } from 'socket.io-client';
import { AnnotationWorkspaceStore } from './app/annotation-store.ts';
import { FakeWorkspaceApi } from './adapters/fake-workspace-api.ts';
import { HttpAnnotationApi } from './adapters/http-annotation-api.ts';
import type { SocketLike } from './adapters/socket-realtime-adapter.ts';
import { CollaborationWorkspace } from './features/annotations/CollaborationWorkspace.tsx';
import { demoModelUrl } from './viewport/demo-model-url.ts';
import type { PinMoveRequest } from './viewport/pin-drag-session.ts';
import { createPinMoveSaver } from './viewport/pin-move-save.ts';
import { ThreeViewportBridge } from './viewport/ThreeViewportBridge.ts';
import { ViewportErrorBoundary } from './viewport/ViewportErrorBoundary.ts';

// three.js + React Three Fiber are large: load the 3D viewer in its own chunk.
const ModelViewport = lazy(() => import('./viewport/ModelViewport.tsx').then((m) => ({ default: m.ModelViewport })));

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';
const mode = import.meta.env.VITE_DATA_MODE === 'live' ? 'live' : 'demo';
const modelId = import.meta.env.VITE_MODEL_ID || 'model-gltf-01';
const bridge = new ThreeViewportBridge();
// TODO(Stream C): in live mode take ModelSummaryDto.downloadUrl from GET /api/v1/models/:id
// (WorkspaceApiPort has no getModel yet) and pass onRequestNewUrl to ModelViewport for URL_EXPIRED.
const modelUrl = import.meta.env.VITE_MODEL_URL || demoModelUrl;
const store = new AnnotationWorkspaceStore(bridge);
const api = mode === 'live' ? new HttpAnnotationApi(apiBaseUrl) : new FakeWorkspaceApi();
// [B7] Saves a dragged pin with the version the drag started from (409 if someone saved it meanwhile).
const pinMoves = createPinMoveSaver({ api, store });
const onPinMoveRequested = (move: PinMoveRequest) => pinMoves.save(move);

function createSocket(token: string) {
  const socket = io(apiBaseUrl, { auth: { token } });
  return { socket: socket as unknown as SocketLike, disconnect: () => socket.disconnect() };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <CollaborationWorkspace
      api={api}
      store={store}
      bridge={bridge}
      modelId={modelId}
      mode={mode}
      createSocket={mode === 'live' ? createSocket : undefined}
      viewport={(
        <ViewportErrorBoundary>
          <Suspense fallback={null}>
            <ModelViewport bridge={bridge} modelUrl={modelUrl} onPinMoveRequested={onPinMoveRequested} onPinDragStart={pinMoves.beginDrag} />
          </Suspense>
        </ViewportErrorBoundary>
      )}
    />
  </React.StrictMode>,
);
