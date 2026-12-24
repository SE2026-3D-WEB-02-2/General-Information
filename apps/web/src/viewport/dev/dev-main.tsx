// Dev-only harness for the Stream B viewport. Uses the real AnnotationWorkspaceStore so data flows
// exactly as in the app: store <-> ThreeViewportBridge <-> ModelViewport.
// Open: npm run dev:web, then http://localhost:5173/src/viewport/dev/index.html
// Query: ?pins=500 (seed pins), ?expired=1 (simulate an expired presigned URL), ?model=<url>
import { StrictMode, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import ReactDOM from 'react-dom/client';
import type { AnnotationDomainSnapshot, AnnotationStatus } from '@spriter/shared';
import { AnnotationWorkspaceStore } from '../../app/annotation-store.ts';
import { ModelViewport } from '../ModelViewport.tsx';
import { ThreeViewportBridge } from '../ThreeViewportBridge.ts';
import { demoModelUrl } from '../demo-model-url.ts';
import type { PinMoveRequest } from '../pin-drag-session.ts';

const params = new URLSearchParams(location.search);
const seedCount = Number(params.get('pins') ?? 3);
const simulateExpired = params.get('expired') === '1';

const bridge = new ThreeViewportBridge();
const store = new AnnotationWorkspaceStore(bridge);
const NEXT_STATUS: Record<AnnotationStatus, AnnotationStatus> = { OPEN: 'IN_PROGRESS', IN_PROGRESS: 'RESOLVED', RESOLVED: 'ARCHIVED', ARCHIVED: 'ARCHIVED' };
let counter = 0;

function snapshotFrom(position: [number, number, number], normal: [number, number, number], status: AnnotationStatus = 'OPEN'): AnnotationDomainSnapshot {
  counter += 1;
  return {
    id: `dev-${counter}`,
    modelId: 'demo',
    authorId: 'dev',
    status,
    version: 1,
    position,
    normal,
    cameraState: { position: [position[0] + 3, position[1] + 3, position[2] + 3], target: position },
    comments: [],
    updatedAt: new Date().toISOString(),
  };
}

// Seed pins on the plinth top (model-local y = 0.4) and tower faces.
const statuses: AnnotationStatus[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'ARCHIVED'];
for (let i = 0; i < seedCount; i++) {
  const t = i / Math.max(seedCount, 1);
  const onTop = i % 3 !== 0;
  store.upsertSnapshot(
    onTop
      ? snapshotFrom([9.2 + ((i * 7.31) % 5.6), 0.4, -9.8 + ((i * 3.17) % 3.6)], [0, 1, 0], statuses[i % 4])
      : snapshotFrom([13.5 + 0.6, 0.5 + t * 2.8, -8], [1, 0, 0], statuses[i % 4]),
  );
}

// Store receives the pick (placement mode switches off); the dev page creates the annotation locally.
store.subscribe(() => {
  const pick = store.getPendingPick();
  if (!pick) return;
  store.clearPendingPick();
  const created = snapshotFrom(pick.position, pick.normal);
  created.cameraState = pick.cameraState;
  created.meshName = pick.meshName;
  store.upsertSnapshot(created);
  store.selectAnnotation(created.id, false);
});

// [B7] Dev stand-in for saving a dragged pin (PATCH { expectedVersion, position, normal } in the real app):
// the pin moves only when the new snapshot (version + 1) arrives, as it would from the server.
function savePinMove({ annotationId, position, normal, cameraState }: PinMoveRequest) {
  const current = store.getAnnotations().find((a) => a.id === annotationId);
  if (!current) return;
  setTimeout(() => store.upsertSnapshot({ ...current, position, normal, cameraState: cameraState ?? current.cameraState, version: current.version + 1 }), 150);
}

const expiredFetch: typeof fetch = async () =>
  new Response('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>', { status: 403 });

function useFps() {
  const [fps, setFps] = useState(0);
  useEffect(() => {
    let frames = 0;
    let last = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      frames++;
      if (now - last >= 1000) {
        const value = (frames * 1000) / (now - last);
        (window as unknown as { __fps: number[] }).__fps ??= [];
        (window as unknown as { __fps: number[] }).__fps.push(value);
        setFps(value);
        frames = 0;
        last = now;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return fps;
}

function DevApp() {
  useSyncExternalStore(store.subscribe, store.getRevision);
  const view = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);
  const [notice, setNotice] = useState('');
  const [expired, setExpired] = useState(simulateExpired);
  const fps = useFps();
  const annotations = store.getAnnotations();
  const selected = store.getSelectedAnnotation();
  const modelUrl = useMemo(
    () => params.get('model') ?? (expired ? `${demoModelUrl}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=1&X-Amz-Signature=x` : demoModelUrl),
    [expired],
  );

  const advance = () => {
    if (!selected) return;
    store.upsertSnapshot({ ...selected, status: NEXT_STATUS[selected.status], version: selected.version + 1 });
  };

  const realtimeBurst = () => {
    let n = 0;
    const timer = setInterval(() => {
      const list = store.getAnnotations();
      const target = list[Math.floor(Math.random() * list.length)];
      if (target) store.handleRealtimeUpdate(target.version, { ...target, status: statuses[n % 3]!, version: target.version + 1 });
      if (++n >= 50) clearInterval(timer);
    }, 100);
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 300px', height: '100%' }}>
      <ModelViewport
        bridge={bridge}
        modelUrl={modelUrl}
        fetchImpl={expired ? expiredFetch : undefined}
        onRequestNewUrl={() => setExpired(false)}
        onNotice={setNotice}
        onPinMoveRequested={savePinMove}
      />
      <aside style={{ padding: 12, overflow: 'auto', borderLeft: '1px solid #2a2d33' }}>
        <h3 style={{ margin: '0 0 8px' }}>Stream B dev</h3>
        <div data-testid="fps">FPS: {fps.toFixed(0)} · pins: {view.pins.length}</div>
        <p style={{ minHeight: 20, color: '#f5a524' }} data-testid="notice">{notice}</p>
        <button type="button" onClick={() => bridge.setPlacementMode(!view.placementMode)}>
          {view.placementMode ? 'Hủy đặt pin' : 'Đặt pin'}
        </button>{' '}
        <button type="button" onClick={advance} disabled={!selected}>Đổi trạng thái</button>{' '}
        <button type="button" onClick={realtimeBurst}>Realtime x50</button>
        <ol style={{ paddingLeft: 18 }}>
          {annotations.slice(0, 60).map((a) => (
            <li key={a.id}>
              <button type="button" onClick={() => store.selectAnnotation(a.id, true)} style={{ fontWeight: a.id === selected?.id ? 700 : 400 }}>
                {a.id} · {a.status}
              </button>
            </li>
          ))}
        </ol>
        {selected ? (
          <pre data-testid="selected" style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>
            {JSON.stringify({ id: selected.id, position: selected.position, normal: selected.normal, meshName: selected.meshName }, null, 1)}
          </pre>
        ) : null}
      </aside>
    </div>
  );
}

(window as unknown as { __dev: unknown }).__dev = { bridge, store };
// StrictMode like main.tsx, so effects that break on mount -> cleanup -> mount show up here too.
ReactDOM.createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DevApp />
  </StrictMode>,
);
