# Live 3D AppShell Integration Guide (Stream A → Stream B & Stream C)

> **Purpose:** Concise, copy-paste-ready wiring guide to close **`P0-2`** (`GET /api/v1/models/:id` + `403 URL_EXPIRED` recovery), **`UI-03`** (live switch to uploaded `.glb`), **`UI-12`** (unified viewport notices + 409 drag conflict forwarding), and composition-root **`UI-02`** (clean logout reset) using **`LiveModelSessionController`** and **`LiveWorkspaceShell`** in `apps/web/src/app/`.
>
> **Merge order:** Merge **`#48`** (`C5` fetch bind) → **`#49`** (`C9` a11y) → rebase **`#46`** (`B5–B8` + `ModelViewport`) → apply the ~20-line wiring below.

---

## 1. Stream C — Add `getModel(modelId)` to `WorkspaceApiPort` & `HttpAnnotationApi`

### `apps/web/src/features/annotations/workspace-ports.ts`
Add one optional method to `WorkspaceApiPort` (already backed by `GET /api/v1/models/:id` in `apps/api/src/http/app-router.ts`):

```ts
getModel?(modelId: string): Promise<ModelSummaryDto>;
```

### `apps/web/src/adapters/http-annotation-api.ts`
Implement `getModel(modelId)` on `HttpAnnotationApi`:

```ts
getModel(modelId: string): Promise<ModelSummaryDto> {
  return this.request(`/api/v1/models/${encodeURIComponent(modelId)}`);
}
```

*(Optional for demo parity: in `FakeWorkspaceApi`, add `async getModel(_id: string): Promise<ModelSummaryDto> { return { ...this.model }; }`.)*

---

## 2. Stream C — Connect `CollaborationWorkspace.tsx` to `LiveWorkspaceShell`

Add these optional props to `CollaborationWorkspaceProps`:

```ts
modelName?: string;
viewportNotice?: string | null;
onDismissViewportNotice?: () => void;
onModelUploaded?: (model: ModelSummaryDto, localObjectUrl?: string) => void;
onSelectModel?: (modelId: string, fallbackName?: string) => Promise<void>;
onLogoutReset?: () => void;
```

Wire the 4 lifecycle seams inside `CollaborationWorkspace`:

```tsx
// 1. Hydrate live presigned downloadUrl after auth token is set (StrictMode-safe)
useEffect(() => {
  if (!session || mode !== 'live') return;
  api.setAccessToken(session.accessToken);
  void onSelectModel?.(activeModelId);
}, [api, session, mode, activeModelId, onSelectModel]);

// 2. Inside uploadModel() right after `const model = await uploader.upload(...)` (fixes UI-03)
const localObjectUrl = model.downloadUrl ? undefined : URL.createObjectURL(uploadFile);
onModelUploaded?.(model, localObjectUrl);

// 3. Inside logout button handler alongside resetting local workspace state (fixes UI-02)
onLogoutReset?.();

// 4. Unify viewport notice + dismiss button in the sidebar banner (fixes UI-12)
const activeNotice = notice || viewportNotice || '';
// On dismiss button click:
() => { setNotice(''); onDismissViewportNotice?.(); }
```

*(Also prefer `props.modelName ?? modelName` in the topbar `<div className="project-title">` so the header stays in sync with `LiveModelSessionState.modelName`.)*

---

## 3. Stream B — Forward 409 Drag Conflicts in `pin-move-save.ts` (`UI-12`)

Add one optional callback to `PinMoveSaveDeps` in `apps/web/src/viewport/pin-move-save.ts` (keeps `R4` intact — zero imports from `features/` or `app/`):

```ts
export interface PinMoveSaveDeps {
  api: { /* existing */ };
  store: { /* existing */ };
  onConflict?: (
    serverSnapshot: AnnotationDomainSnapshot,
    attemptedPatch: { position: Vec3; normal: Vec3 },
  ) => void;
}
```

And inside `patchPin()` when `result.statusCode === 409 && result.serverSnapshot`:

```ts
deps.store.upsertSnapshot(result.serverSnapshot);
deps.onConflict?.(result.serverSnapshot, { position: move.position, normal: move.normal });
```

> **Note on `store.recordConflict(...)` (`handleDragConflict` opt-in):**
> Because `pin-move-save.ts` already upserts `result.serverSnapshot` into the store and Stream C's current 409 conflict modal is driven by `AnnotationThreadController` (no UI component consumes `store.getActiveConflict()` yet), `LiveModelSessionController.handleDragConflict(...)` defaults to **`options?.recordInStore = false`**. That surfaces a clean `viewportNotice` without leaving an orphaned `activeConflict` stuck in `AnnotationWorkspaceStore`. Once Stream C wires a UI consumer for `store.getActiveConflict()`, callers can opt in via:
> ```ts
> sessionController.handleDragConflict(serverSnapshot, attemptedPatch, undefined, {
>   recordInStore: true,
> });
> ```

---

## 4. Composition Root — Wire `<LiveWorkspaceShell>` in `apps/web/src/main.tsx`

Replace the static `const modelUrl = ...` in `apps/web/src/main.tsx` with `LiveModelSessionController` + `LiveWorkspaceShell`:

```tsx
import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { io } from 'socket.io-client';
import {
  AnnotationWorkspaceStore,
  LiveModelSessionController,
  LiveWorkspaceShell,
} from './app/index.ts';
import { FakeWorkspaceApi } from './adapters/fake-workspace-api.ts';
import { HttpAnnotationApi } from './adapters/http-annotation-api.ts';
import type { SocketLike } from './adapters/socket-realtime-adapter.ts';
import { CollaborationWorkspace } from './features/annotations/CollaborationWorkspace.tsx';
import { demoModelUrl } from './viewport/demo-model-url.ts';
import type { PinMoveRequest } from './viewport/pin-drag-session.ts';
import { createPinMoveSaver } from './viewport/pin-move-save.ts';
import { ThreeViewportBridge } from './viewport/ThreeViewportBridge.ts';
import { ViewportErrorBoundary } from './viewport/ViewportErrorBoundary.ts';

const ModelViewport = lazy(() =>
  import('./viewport/ModelViewport.tsx').then((m) => ({ default: m.ModelViewport })),
);

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';
const mode = import.meta.env.VITE_DATA_MODE === 'live' ? 'live' : 'demo';
const initialModelId = import.meta.env.VITE_MODEL_ID || 'model-gltf-01';
const fallbackModelUrl = import.meta.env.VITE_MODEL_URL || demoModelUrl;

const bridge = new ThreeViewportBridge();
const store = new AnnotationWorkspaceStore(bridge);
const api = mode === 'live' ? new HttpAnnotationApi(apiBaseUrl) : new FakeWorkspaceApi();

const sessionController = new LiveModelSessionController({
  mode,
  initialModelId,
  fallbackModelUrl,
  resolver: api,
  store,
  bridge,
});

const pinMoves = createPinMoveSaver({
  api,
  store,
  onConflict: (serverSnapshot, attemptedPatch) =>
    sessionController.handleDragConflict(serverSnapshot, attemptedPatch),
});
const onPinMoveRequested = (move: PinMoveRequest) => pinMoves.save(move);

function createSocket(token: string) {
  const socket = io(apiBaseUrl, { auth: { token } });
  return { socket: socket as unknown as SocketLike, disconnect: () => socket.disconnect() };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LiveWorkspaceShell
      controller={sessionController}
      renderViewport={({ modelUrl, onRequestNewUrl, onNotice }) => (
        <ViewportErrorBoundary>
          <Suspense fallback={null}>
            <ModelViewport
              bridge={bridge}
              modelUrl={modelUrl}
              onRequestNewUrl={() => { void onRequestNewUrl(); }}
              onNotice={onNotice}
              onPinMoveRequested={onPinMoveRequested}
              onPinDragStart={pinMoves.beginDrag}
            />
          </Suspense>
        </ViewportErrorBoundary>
      )}
      renderWorkspace={({
        state,
        viewport,
        onModelUploaded,
        onSelectModel,
        onLogoutReset,
        onDismissViewportNotice,
      }) => (
        <CollaborationWorkspace
          api={api}
          store={store}
          bridge={bridge}
          modelId={state.activeModelId}
          modelName={state.modelName}
          mode={mode}
          createSocket={mode === 'live' ? createSocket : undefined}
          viewport={viewport}
          viewportNotice={state.viewportNotice ?? state.urlError}
          onDismissViewportNotice={onDismissViewportNotice}
          onModelUploaded={onModelUploaded}
          onSelectModel={onSelectModel}
          onLogoutReset={onLogoutReset}
        />
      )}
    />
  </React.StrictMode>,
);
```

---

## Architectural Guardrail Checklist
- **`R4` (`viewport-features-isolated`) & `R5` (`no-three-in-features`):** `apps/web/src/app/**` imports **only** `@spriter/shared` and `react` (zero `three`, `@react-three/*`, `features/`, `adapters/`, or `viewport/` imports).
- **Blob Memory Safety:** Passing `localObjectUrl` to `handleModelUploaded(model, localObjectUrl)` transfers ownership to `LiveModelSessionController` — if `model.downloadUrl` takes precedence over a distinct `blob:` `localObjectUrl`, the superseded blob URL is revoked immediately, and any adopted blob URL is revoked on replacement, model switch, refresh, logout, or `LiveWorkspaceShell` unmount (`controller.dispose()`).
- **Verification:** Run `npm run typecheck && npm run verify && npm run build:web` after applying the wiring.
