import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { io } from 'socket.io-client';
import { AnnotationWorkspaceStore, LiveModelSessionController, LiveWorkspaceShell } from './app/index.ts';
import { FakeWorkspaceApi } from './adapters/fake-workspace-api.ts';
import { HttpAnnotationApi } from './adapters/http-annotation-api.ts';
import { createModelDownloadFetch } from './adapters/model-download.ts';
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
const fallbackModelUrl = import.meta.env.VITE_MODEL_URL || demoModelUrl;
const store = new AnnotationWorkspaceStore(bridge);
const api = mode === 'live' ? new HttpAnnotationApi(apiBaseUrl) : new FakeWorkspaceApi();
const modelSession = new LiveModelSessionController({
  mode, initialModelId: modelId, fallbackModelUrl, resolver: api, store, bridge,
});
const fetchModel = mode === 'live'
  ? createModelDownloadFetch(modelSession.getSnapshot, modelSession.requestNewUrl)
  : undefined;
// [B7] Saves a dragged pin with the version the drag started from (409 if someone saved it meanwhile).
const pinMoves = createPinMoveSaver({ api, store });
const onPinMoveRequested = (move: PinMoveRequest) => pinMoves.save(move);

function createSocket(token: string) {
  const socket = io(apiBaseUrl, { auth: { token } });
  return { socket: socket as unknown as SocketLike, disconnect: () => socket.disconnect() };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LiveWorkspaceShell
      controller={modelSession}
      renderViewport={({ modelId: activeModelId, modelUrl, urlRefreshCount, onRequestNewUrl, onNotice }) => (
        <ViewportErrorBoundary>
          <Suspense fallback={null}>
            <ModelViewport
              key={activeModelId}
              bridge={bridge}
              modelUrl={modelUrl}
              urlRefreshCount={urlRefreshCount}
              fetchImpl={fetchModel}
              onRequestNewUrl={mode === 'live' ? () => { void onRequestNewUrl(); } : undefined}
              onNotice={onNotice}
              onPinMoveRequested={onPinMoveRequested}
              onPinDragStart={pinMoves.beginDrag}
            />
          </Suspense>
        </ViewportErrorBoundary>
      )}
      renderWorkspace={({ state, viewport, onModelUploaded, onSelectModel, onLogoutReset, onDismissViewportNotice }) => (
        <CollaborationWorkspace
          api={api}
          store={store}
          bridge={bridge}
          modelId={state.activeModelId}
          modelName={state.modelName}
          modelNotice={state.viewportNotice}
          modelUrlError={state.urlError}
          mode={mode}
          createSocket={mode === 'live' ? createSocket : undefined}
          viewport={viewport}
          onModelUploaded={onModelUploaded}
          onSelectModel={onSelectModel}
          onLogoutReset={onLogoutReset}
          onDismissModelNotice={onDismissViewportNotice}
        />
      )}
    />
  </React.StrictMode>,
);
