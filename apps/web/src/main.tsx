import React, { Suspense, lazy, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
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
import type { PinScreenPos } from './viewport/pin-projection.ts';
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
const pinMoves = createPinMoveSaver({
  api,
  store,
  onConflict: (serverSnapshot, attemptedPatch) => {
    modelSession.handleDragConflict(
      serverSnapshot,
      attemptedPatch,
      'Pin vừa được người khác cập nhật; đã tải lại bản mới nhất.',
    );
  },
});
const onPinMoveRequested = (move: PinMoveRequest) => pinMoves.save(move);
const getPendingPick = () => store.getPendingPick();

function createSocket(token: string) {
  const socket = io(apiBaseUrl, { auth: { token } });
  return { socket: socket as unknown as SocketLike, disconnect: () => socket.disconnect() };
}

/** A pin under the pointer, in pixels from the top-left corner of the viewer. */
type PinHover = Pick<PinScreenPos, 'annotationId' | 'x' | 'y'>;

/** Holds the hover and popover state shared by the 3D canvas and the 2D workspace, which never import each other (R4). */
function SpriterApp() {
  const [canvasHoveredPin, setCanvasHoveredPin] = useState<PinHover | null>(null);
  const [sidebarHoveredPinId, setSidebarHoveredPinId] = useState<string | null>(null);
  const [selectedPinScreenPos, setSelectedPinScreenPos] = useState<PinScreenPos | null>(null);
  const [pinPopoverOpen, setPinPopoverOpen] = useState(false);
  const [isDraggingPin, setIsDraggingPin] = useState(false);
  const pendingPick = useSyncExternalStore(store.subscribe, getPendingPick, getPendingPick);

  const handlePinHoverChange = useCallback((hover: PinHover | null) => setCanvasHoveredPin(hover), []);
  const handleSidebarPinHover = useCallback((annotationId: string | null) => setSidebarHoveredPinId(annotationId), []);
  const handleSelectedPinScreenPos = useCallback((pos: PinScreenPos | null) => setSelectedPinScreenPos(pos), []);
  const handlePinDragStateChange = useCallback((dragging: boolean) => setIsDraggingPin(dragging), []);
  const handleDismissPinPopover = useCallback(() => setPinPopoverOpen(false), []);
  const handleCanvasPinClick = useCallback(() => {
    // While a new pin is being placed the popover is hidden; opening it now would show it on that new pin later.
    if (bridge.getSnapshot().placementMode || store.getPendingPick()) return;
    setPinPopoverOpen(true);
  }, []);

  const resetPinOverlays = useCallback(() => {
    setCanvasHoveredPin(null);
    setSidebarHoveredPinId(null);
    setSelectedPinScreenPos(null);
    setPinPopoverOpen(false);
    setIsDraggingPin(false);
  }, []);

  // The new pin is selected once it is saved: a popover left open would jump onto it.
  useEffect(() => bridge.subscribe(() => {
    if (!bridge.getSnapshot().placementMode) return;
    setPinPopoverOpen(false);
    setCanvasHoveredPin(null);
  }), []);

  // The selection can end without a click here (pin deleted by someone else, filter, Escape): a popover
  // left open would come back on the next pin selected in the sidebar.
  useEffect(() => store.subscribe(() => {
    if (!store.getSelectedId()) setPinPopoverOpen(false);
  }), []);

  return (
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
              hoveredPinId={sidebarHoveredPinId}
              pendingPick={pendingPick}
              onPinHoverChange={handlePinHoverChange}
              onSelectedPinScreenPos={handleSelectedPinScreenPos}
              onCanvasPinClick={handleCanvasPinClick}
              onCanvasEmptyClick={handleDismissPinPopover}
              onPinDragStateChange={handlePinDragStateChange}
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
          onModelUploaded={(model, localObjectUrl) => {
            resetPinOverlays();
            onModelUploaded(model, localObjectUrl);
          }}
          onSelectModel={(selectedId, fallbackName) => {
            resetPinOverlays();
            return onSelectModel(selectedId, fallbackName);
          }}
          onLogoutReset={() => {
            resetPinOverlays();
            onLogoutReset();
          }}
          onDismissModelNotice={onDismissViewportNotice}
          hoveredPin={canvasHoveredPin}
          onSidebarPinHover={handleSidebarPinHover}
          selectedPinScreenPos={selectedPinScreenPos}
          pinPopoverOpen={pinPopoverOpen}
          onDismissPinPopover={handleDismissPinPopover}
          isDraggingPin={isDraggingPin}
        />
      )}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SpriterApp />
  </React.StrictMode>,
);
