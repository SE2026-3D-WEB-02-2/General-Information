import { Canvas, type ThreeEvent, useFrame, useThree } from '@react-three/fiber';
import CameraControls from 'camera-controls';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import {
  Box3,
  type Camera,
  DoubleSide,
  DynamicDrawUsage,
  GridHelper,
  type Group,
  InstancedBufferAttribute,
  type InstancedMesh,
  type Intersection,
  MathUtils,
  Matrix4,
  type Mesh,
  MeshBasicMaterial,
  type PerspectiveCamera,
  Quaternion,
  Raycaster,
  RingGeometry,
  Sphere,
  SphereGeometry,
  Spherical,
  Vector2,
  Vector3,
  Vector4,
} from 'three';
import type { Vec3 } from '@spriter/shared';
import type { SurfacePick, ViewportPinMarker } from './bridge.ts';
import { CameraFlight } from './camera-flight.ts';
import { CameraPoseTracker } from './camera-pose-tracker.ts';
import { type CameraFraming, computeCameraFraming, viewportAspect } from './camera-framing.ts';
import { disposeModel, ModelHolder } from './model-dispose.ts';
import { initialModelLoadState, modelLoadReducer } from './model-load-state.ts';
import { loadModelWithState } from './model-loader.ts';
import { OCCLUSION_CHECKS_PER_FRAME, OcclusionScheduler } from './occlusion-scheduler.ts';
import { DragInteraction } from './drag-interaction.ts';
import { attachDragPointerListeners } from './drag-pointer-listeners.ts';
import { describeDragEnd, PinDragSession, type PinMoveRequest } from './pin-drag-session.ts';
import { PinInstanceLayout } from './pin-instances.ts';
import { createPinMaterial, PIN_OPACITY_ATTRIBUTE } from './pin-material.ts';
import { PIN_STATUS_COLORS, pinDisplayPosition, pinMarkerSize, pinSurfaceOffset, SELECTED_PIN_SCALE } from './pin-presentation.ts';
import { type PinScreenPos, PinScreenReporter, projectPinToScreen } from './pin-projection.ts';
import { retainDisposable } from './retain-disposable.ts';
import { CLICK_MOVE_TOLERANCE_PX, cameraStateToModel, cameraStateToWorld, handlePlacementClick, surfacePickFromIntersection } from './surface-pick.ts';
import { boundsFromObject, prepareModelForRaycast } from './three-model.ts';
import type { ThreeViewportBridge } from './ThreeViewportBridge.ts';

CameraControls.install({ THREE: { Vector2, Vector3, Vector4, Quaternion, Matrix4, Spherical, Box3, Sphere, Raycaster } });

/** Pin hover and canvas signals for the host's popover. Positions are pixels inside the viewport, origin top-left. */
interface CanvasSignals {
  /** The pin under the pointer, again when it moves on screen; null when there is none or the camera moved. */
  onPinHoverChange?: (hover: { annotationId: string; x: number; y: number } | null) => void;
  /** Where the selected pin is on screen; null without a selection and while a pin is dragged. */
  onSelectedPinScreenPos?: (pos: PinScreenPos | null) => void;
  /** A click on a pin, after the bridge was told (`onPinSelected`). */
  onCanvasPinClick?: (annotationId: string) => void;
  /** A click on the background or on the model outside a pin, not in placement mode and not after an orbit. */
  onCanvasEmptyClick?: () => void;
  /** true once a pressed pin moved past the click tolerance, until it is released or cancelled. A plain click reports nothing. */
  onPinDragStateChange?: (dragging: boolean) => void;
}

/** Where a new pin would go, in model-local space like the pins. */
type PendingPick = NonNullable<ModelViewportProps['pendingPick']>;

export interface ModelViewportProps extends CanvasSignals {
  bridge: ThreeViewportBridge;
  /** .glb URL, e.g. the presigned GET URL (`downloadUrl`) from GET /api/v1/models/:id. Empty while there is none yet: nothing is fetched. */
  modelUrl: string;
  /** A successful renewal may return the same URL, so rerun the load for each renewal. */
  urlRefreshCount?: number;
  /** Called when the presigned URL answered 403 (URL_EXPIRED), so the host can fetch a fresh one. */
  onRequestNewUrl?: () => void;
  /** Short user-facing messages (a pick that could not be placed, a locked pin). Without it they are shown in the viewport. */
  onNotice?: (message: string) => void;
  /**
   * [B7] Called after a pin was dragged to an allowed new place. The host saves it (PATCH with
   * expectedVersion); the pin moves when the store applies the server snapshot. Without it a move is not saved.
   * It may resolve to a message for the user (e.g. a 409/422 from the server), see savePinMove.
   */
  onPinMoveRequested?: (move: PinMoveRequest) => void | Promise<string | null | void>;
  /**
   * [B7] Called when a pin is pressed to start a drag. The host records the pin's current version so
   * the save is based on it (createPinMoveSaver): a concurrent save by someone else then ends in 409.
   */
  onPinDragStart?: (annotationId: string) => void;
  /** A pin to highlight from outside, e.g. hovered in the sidebar list. The pin under the pointer wins. */
  hoveredPinId?: string | null;
  /** The picked point of a pin that is not saved yet. Marked on the model until the host clears it (saved or cancelled). */
  pendingPick?: Pick<SurfacePick, 'position' | 'normal'> | null;
  /** Test/dev hook to replace fetch. */
  fetchImpl?: typeof fetch;
  className?: string;
}

/**
 * 3D viewport (Stream B). Glue only: every rule and number lives in a tested module
 * (model-load-state, surface-pick, camera-framing, camera-focus, pin-instances, occlusion-scheduler).
 */
export function ModelViewport({
  bridge,
  modelUrl,
  urlRefreshCount,
  onRequestNewUrl,
  onNotice,
  onPinMoveRequested,
  onPinDragStart,
  hoveredPinId,
  pendingPick,
  onPinHoverChange,
  onSelectedPinScreenPos,
  onCanvasPinClick,
  onCanvasEmptyClick,
  onPinDragStateChange,
  fetchImpl,
  className,
}: ModelViewportProps) {
  const [load, dispatch] = useReducer(modelLoadReducer, initialModelLoadState);
  const [model, setModel] = useState<Group | null>(null);
  const holder = useMemo(() => new ModelHolder(), []);
  const loadCounter = useRef(0);
  /** Registered by ViewportScene while a model is on screen: flies back to the model's first framing. */
  const resetViewRef = useRef<(() => void) | null>(null);
  const [ownNotice, setOwnNotice] = useState('');
  const notify = useCallback((message: string) => (onNotice ? onNotice(message) : setOwnNotice(message)), [onNotice]);
  useEffect(() => {
    if (!ownNotice) return;
    const timer = setTimeout(() => setOwnNotice(''), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [ownNotice]);

  // [B5] Load the model when the URL changes or is renewed. A load that is aborted disposes
  // what it loaded; a loaded scene that never reached the screen is disposed in the cleanup.
  useEffect(() => {
    const loadId = ++loadCounter.current;
    const controller = new AbortController();
    let loaded: Group | null = null;
    setModel(null);
    if (!modelUrl) {
      dispatch({ type: 'RESET' });
      return;
    }
    void loadModelWithState(modelUrl, loadId, dispatch, { signal: controller.signal, fetchImpl }).then((scene) => {
      if (!scene || controller.signal.aborted) return;
      prepareModelForRaycast(scene);
      loaded = scene;
      setModel(scene);
    });
    return () => {
      controller.abort();
      if (loaded && loaded !== holder.current) disposeModel(loaded);
    };
  }, [modelUrl, urlRefreshCount, fetchImpl, holder]);
  // [B5] Dispose the previous model only after React has removed it from the scene, so the render
  // loop never draws (and re-uploads to the GPU) a disposed model. Also on unmount.
  useEffect(() => holder.set(model), [model, holder]);
  useEffect(() => () => holder.clear(), [holder]);

  const pinDragActive = useRef(false);
  const reportDragState = (dragging: boolean) => {
    pinDragActive.current = dragging;
    onPinDragStateChange?.(dragging);
  };
  // R3F calls this only when the click hit nothing and the pointer travelled at most 2 px, which is
  // stricter than CLICK_MOVE_TOLERANCE_PX. It also reports contextmenu (a right-button pan) and dblclick.
  const onPointerMissed = (event: MouseEvent) => {
    if (event.type !== 'click' || pinDragActive.current || bridge.getSnapshot().placementMode) return;
    onCanvasEmptyClick?.();
  };

  return (
    <div className={className} style={{ position: 'relative', width: '100%', height: '100%', minHeight: 320 }} data-testid="model-viewport">
      <Canvas camera={{ fov: 50, near: 0.01, far: 1000, position: [3, 3, 3] }} dpr={[1, 2]} gl={{ antialias: true }} onPointerMissed={onPointerMissed}>
        <color attach="background" args={['#111823']} />
        {/* Studio light: soft sky/ground fill, then warm key, cool fill and mint rim. */}
        <hemisphereLight args={['#e2eeff', '#1e293b', 1.6]} />
        <directionalLight position={[6, 12, 8]} intensity={1.65} color="#fff8ef" />
        <directionalLight position={[-8, 5, -5]} intensity={0.75} color="#93c5fd" />
        <directionalLight position={[0, 4, -10]} intensity={0.6} color="#92edc2" />
        {model ? (
          <ViewportScene
            model={model}
            bridge={bridge}
            resetViewRef={resetViewRef}
            onNotice={notify}
            onPinMoveRequested={onPinMoveRequested}
            onPinDragStart={onPinDragStart}
            hoveredPinId={hoveredPinId}
            pendingPick={pendingPick}
            onPinHoverChange={onPinHoverChange}
            onSelectedPinScreenPos={onSelectedPinScreenPos}
            onCanvasPinClick={onCanvasPinClick}
            onCanvasEmptyClick={onCanvasEmptyClick}
            onPinDragStateChange={reportDragState}
          />
        ) : null}
      </Canvas>
      {load.status === 'LOADING' ? (
        <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={load.progressPercent} style={overlayStyle}>
          Đang tải model{' '}
          {load.totalBytes === null ? `${(load.loadedBytes / 1048576).toFixed(1)} MB` : `${load.progressPercent}%`}
        </div>
      ) : null}
      {load.status === 'ERROR' ? (
        <div role="alert" data-reason={load.reasonCode} style={{ ...overlayStyle, background: '#4a1d1f' }}>
          {load.message}
          {load.reasonCode === 'URL_EXPIRED' && onRequestNewUrl ? (
            <button type="button" onClick={onRequestNewUrl} style={{ marginLeft: 8 }}>
              Lấy đường dẫn mới
            </button>
          ) : null}
        </div>
      ) : null}
      {ownNotice ? (
        <div role="status" style={{ ...overlayStyle, bottom: 'auto', top: 'var(--viewport-inset-top, 12px)' }}>
          {ownNotice}
        </div>
      ) : null}
      {/* Only with a model on screen, so it never shares the bottom edge with the progress or error message. */}
      {model ? <ViewportHud onResetView={() => resetViewRef.current?.()} /> : null}
    </div>
  );
}

/** Bottom-right controls. Only the button takes the pointer, so orbit and pin drag work under the hint. */
function ViewportHud({ onResetView }: { onResetView: () => void }) {
  return (
    <div style={hudFrameStyle}>
      <style>{HUD_CSS}</style>
      <div style={hudStyle} data-testid="viewport-hud">
        <button type="button" className="viewport-hud__reset" aria-label="Đặt lại góc nhìn 3D" onClick={onResetView}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5" />
            <circle cx="8" cy="8" r="2" />
          </svg>
          Đặt lại góc nhìn
        </button>
        <span className="viewport-hud__hint">Kéo xoay · Cuộn zoom · N đặt pin</span>
      </div>
    </div>
  );
}

const NOTICE_MS = 4000;

const overlayStyle: React.CSSProperties = {
  position: 'absolute',
  left: 16,
  // The host sets these when it draws its own bars over the top and bottom of the viewport.
  bottom: 'var(--viewport-inset-bottom, 12px)',
  padding: '6px 10px',
  borderRadius: 6,
  background: 'rgba(0,0,0,0.65)',
  color: '#fff',
  font: '13px system-ui, sans-serif',
};

/** Spans the viewport width so the hint can be hidden by the width of the viewport, not of the window. */
const hudFrameStyle: React.CSSProperties = {
  position: 'absolute',
  left: 16,
  right: 18,
  bottom: 'var(--viewport-inset-bottom, 12px)',
  zIndex: 2,
  display: 'flex',
  justifyContent: 'flex-end',
  containerType: 'inline-size',
  pointerEvents: 'none',
};

const hudStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '5px 8px',
  borderRadius: 10,
  border: '1px solid rgba(148, 163, 184, 0.22)',
  background: 'rgba(13, 20, 31, 0.78)',
  backdropFilter: 'blur(10px)',
  WebkitBackdropFilter: 'blur(10px)',
  color: '#cbd5e1',
  font: '12px system-ui, sans-serif',
  whiteSpace: 'nowrap',
  userSelect: 'none',
};

/** What inline styles cannot express: hover, keyboard focus and the narrow-viewport rule. */
const HUD_CSS = `
.viewport-hud__reset{display:inline-flex;align-items:center;gap:6px;padding:4px 7px;border:0;border-radius:6px;background:transparent;color:#edf3f7;font:inherit;font-weight:600;cursor:pointer;pointer-events:auto}
.viewport-hud__reset:hover{background:rgba(148,163,184,.18)}
.viewport-hud__reset:focus-visible{outline:2px solid #92edc2;outline-offset:1px}
.viewport-hud__hint{padding-left:9px;border-left:1px solid rgba(148,163,184,.28)}
@container (max-width:380px){.viewport-hud__hint{display:none}}
`;

interface SceneProps extends CanvasSignals {
  model: Group;
  bridge: ThreeViewportBridge;
  resetViewRef: React.RefObject<(() => void) | null>;
  onNotice?: (message: string) => void;
  onPinMoveRequested?: ModelViewportProps['onPinMoveRequested'];
  onPinDragStart?: (annotationId: string) => void;
  hoveredPinId?: string | null;
  pendingPick?: PendingPick | null;
}

/** World-space extent of the model, measured once per model. */
interface ModelExtent {
  center: Vec3;
  minY: number;
  radius: number;
}

function ViewportScene({ model, bridge, resetViewRef, onCanvasEmptyClick, ...pinProps }: SceneProps) {
  const { onNotice, pendingPick } = pinProps;
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const gl = useThree((s) => s.gl);
  const size = useThree((s) => s.size);
  // Created without a DOM element and connected in an effect: under StrictMode React runs effect
  // cleanups once after mount, and dispose() in a cleanup would leave the controls disconnected.
  const controls = useMemo(() => new CameraControls(camera), [camera]);
  const flight = useMemo(() => new CameraFlight(controls), [controls]);
  const [extent, setExtent] = useState<ModelExtent | null>(null);
  const initialFraming = useRef<CameraFraming | null>(null);
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);

  useEffect(() => {
    const disconnectFlight = flight.connect(gl.domElement); // before the controls, see CameraFlight.connect
    controls.connect(gl.domElement);
    return () => {
      controls.disconnect();
      disconnectFlight();
    };
  }, [controls, flight, gl]);
  // Priority -1: before the pin layer, which runs first otherwise and would project with the last frame's camera.
  useFrame((_, delta) => {
    controls.update(delta);
  }, -1);

  // [B1] Frame once per model. Pin updates and resizes never re-frame (B6: no camera reset). A viewport
  // without an area cannot be framed (aspect 0 puts the camera at infinity): that waits for its first real size.
  const aspect = viewportAspect(size);
  const framedFor = useRef<{ model: Group; controls: CameraControls } | null>(null);
  useLayoutEffect(() => {
    if (aspect === null) return;
    if (framedFor.current?.model === model && framedFor.current.controls === controls) return;
    framedFor.current = { model, controls };
    const bounds = boundsFromObject(model);
    const framing = computeCameraFraming(bounds, { fovDeg: camera.fov, aspect });
    camera.near = framing.near;
    camera.far = framing.far;
    camera.updateProjectionMatrix();
    controls.minDistance = framing.minDistance;
    controls.maxDistance = framing.maxDistance;
    void controls.setLookAt(...framing.position, ...framing.target, false);
    initialFraming.current = framing;
    setExtent({ center: framing.center, minY: bounds.min[1], radius: framing.radius });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally only when the model changes or the first real size arrives
  }, [model, controls, aspect === null]);

  // "Đặt lại góc nhìn": back to the framing the model opened with, only when the user asks for it.
  useEffect(() => {
    resetViewRef.current = () => {
      const framing = initialFraming.current;
      if (framing) flight.flyTo(framing);
    };
    return () => {
      resetViewRef.current = null;
    };
  }, [flight, resetViewRef]);

  // [B4] focusCamera(cameraState) -> setLookAt(..., true); cameraState is model-local. Not before the
  // framing, which would overwrite it: until then the bridge keeps the request.
  const framed = extent !== null;
  useEffect(() => {
    if (!framed) return;
    return bridge.attachCameraDriver((state) => flight.flyTo(cameraStateToWorld(state, model)));
  }, [bridge, flight, model, framed]);

  useEffect(() => {
    gl.domElement.style.cursor = restCursor(snapshot.placementMode);
  }, [gl, snapshot.placementMode]);

  // [B2] A real click (not an orbit drag) on the mesh in placement mode -> SurfacePick in model-local space.
  const onModelClick = (event: ThreeEvent<MouseEvent>) => {
    if (!snapshot.placementMode) {
      if (event.delta > CLICK_MOVE_TOLERANCE_PX) return; // orbit drag, not a click
      // A pin was hit too (e.g. a faded one behind the model): the click is the pin's.
      if (event.intersections.some((hit) => hit.eventObject !== event.eventObject)) return;
      event.stopPropagation(); // the ray hits several faces of the model; report the click once
      onCanvasEmptyClick?.();
      return;
    }
    event.stopPropagation();
    handlePlacementClick(
      {
        placementMode: snapshot.placementMode,
        pointerMovePx: event.delta,
        hit: event as unknown as Intersection,
        modelRoot: model,
        camera: { position: camera.position.toArray(), target: controls.getTarget(new Vector3()).toArray() },
      },
      (pick) => bridge.emitSurfacePick(pick),
      () => onNotice?.('Không đặt được pin tại điểm này.'),
    );
  };

  // Live preview of the point a click would pick. A ref, not state: it changes on every pointer move.
  const aiming = snapshot.placementMode && !pendingPick;
  const aimPickRef = useRef<PendingPick | null>(null);
  const clearAim = useCallback(() => {
    aimPickRef.current = null;
  }, []);
  useEffect(() => clearAim, [aiming, model, clearAim]);
  const onModelPointerMove = (event: ThreeEvent<PointerEvent>) => {
    // Only the nearest surface. First, because it sends the pointer-out of the surfaces behind it.
    event.stopPropagation();
    // A pin in front of the surface takes the click, so no new pin would be placed here.
    const pinInFront = event.intersections[0]?.eventObject !== event.eventObject;
    aimPickRef.current = pinInFront
      ? null
      : surfacePickFromIntersection(event as unknown as Intersection, model, {
          position: camera.position.toArray(),
          target: controls.getTarget(new Vector3()).toArray(),
        });
  };

  return (
    <>
      {/* Pointer-move handlers only while aiming: with them R3F raycasts the model on every pointer move. */}
      <primitive
        object={model}
        onClick={onModelClick}
        onPointerMove={aiming ? onModelPointerMove : undefined}
        onPointerOut={aiming ? clearAim : undefined}
      />
      {extent ? <ReferenceGrid extent={extent} /> : null}
      <PinLayer
        model={model}
        bridge={bridge}
        pins={snapshot.pins}
        placementMode={snapshot.placementMode}
        aiming={aiming}
        aimPickRef={aimPickRef}
        radius={extent?.radius ?? 1}
        controls={controls}
        {...pinProps}
      />
    </>
  );
}

const GRID_DIVISIONS = 18;
/** Grid size and its gap below the model follow the model radius, so tiny and huge models get the same look. */
const GRID_SIZE_PER_RADIUS = 4.5;
const MIN_GRID_SIZE = 0.2;
const GRID_GAP_PER_RADIUS = 0.002;
const MIN_GRID_GAP = 0.0005;

/** CAD-style floor just below the model. Decoration only: it is never a raycast target. */
function ReferenceGrid({ extent }: { extent: ModelExtent }) {
  const size = Math.max(extent.radius * GRID_SIZE_PER_RADIUS, MIN_GRID_SIZE);
  const gap = Math.max(extent.radius * GRID_GAP_PER_RADIUS, MIN_GRID_GAP);
  const grid = useMemo(() => {
    const helper = new GridHelper(size, GRID_DIVISIONS, '#2b3d52', '#1c2736');
    helper.material.transparent = true;
    helper.material.opacity = 0.55;
    helper.material.depthWrite = false;
    helper.material.toneMapped = false;
    return helper;
  }, [size]);
  // GridHelper.dispose() frees its geometry and its material.
  useEffect(() => retainDisposable(grid), [grid]);
  return <primitive object={grid} position={[extent.center[0], extent.minY - gap, extent.center[2]]} raycast={() => null} />;
}

function restCursor(placementMode: boolean): string {
  return placementMode ? 'crosshair' : '';
}

interface PinLayerProps extends Omit<CanvasSignals, 'onCanvasEmptyClick'> {
  model: Group;
  bridge: ThreeViewportBridge;
  pins: ReadonlyArray<ViewportPinMarker>;
  placementMode: boolean;
  /** Placement mode, before a point is picked: the surface under the pointer is marked. */
  aiming: boolean;
  aimPickRef: React.RefObject<PendingPick | null>;
  radius: number;
  controls: CameraControls;
  onNotice?: (message: string) => void;
  onPinMoveRequested?: ModelViewportProps['onPinMoveRequested'];
  onPinDragStart?: (annotationId: string) => void;
  hoveredPinId?: string | null;
  pendingPick?: PendingPick | null;
}

interface DragState {
  index: number;
  session: PinDragSession;
  preview: ViewportPinMarker;
  /** The press became a drag (`session.hasStarted`); until then it is still a click. */
  moved: boolean;
  /** Pointer-down point in client pixels: the drag starts only after more than 5 px of travel. */
  downX: number;
  downY: number;
  /** The pointer that started the drag; other fingers are ignored. */
  pointerId: number;
}

/** [B3][B7][B8] All pins in one InstancedMesh (one draw call), drawn on top of the model, faded when occluded, draggable. */
function PinLayer({
  model,
  bridge,
  pins,
  placementMode,
  aiming,
  aimPickRef,
  radius,
  controls,
  onNotice,
  onPinMoveRequested,
  onPinDragStart,
  hoveredPinId,
  pendingPick,
  onPinHoverChange,
  onSelectedPinScreenPos,
  onCanvasPinClick,
  onPinDragStateChange,
}: PinLayerProps) {
  const camera = useThree((s) => s.camera);
  const gl = useThree((s) => s.gl);
  const raycaster = useThree((s) => s.raycaster);
  const canvasSize = useThree((s) => s.size);
  const [drag, setDrag] = useState<DragState | null>(null);
  /** The current press was a drag or was cancelled (Escape): the click the browser sends on release must not select the pin. */
  const pressCancelled = useRef(false);
  const meshRef = useRef<InstancedMesh>(null);
  const layout = useMemo(() => new PinInstanceLayout(), []);
  const scheduler = useMemo(() => new OcclusionScheduler(OCCLUSION_CHECKS_PER_FRAME), []);
  const [capacity, setCapacity] = useState(512);
  const material = useMemo(() => createPinMaterial(), []);
  const geometry = useMemo(() => {
    // Markers occupy only a few pixels at the model's review distance. Use fewer
    // segments to reduce vertex and triangle processing for hundreds of instances.
    const sphere = new SphereGeometry(1, 8, 6);
    sphere.setAttribute(PIN_OPACITY_ATTRIBUTE, new InstancedBufferAttribute(new Float32Array(capacity).fill(1), 1).setUsage(DynamicDrawUsage));
    return sphere;
  }, [capacity]);
  const offset = pinSurfaceOffset(radius);
  const size = pinMarkerSize(radius);

  // Not dispose() in the cleanup: StrictMode cleans up and mounts again with the same geometry and material.
  useEffect(() => retainDisposable(geometry), [geometry]);
  useEffect(() => retainDisposable(material), [material]);
  const interaction = useMemo(
    () => new DragInteraction(controls, gl.domElement, () => restCursor(bridge.getSnapshot().placementMode)),
    [controls, gl, bridge],
  );
  // Unmounted mid-drag (logout, another model): give the camera controls and the cursor back.
  useEffect(() => () => interaction.end(), [interaction]);
  if (pins.length > capacity) setCapacity(Math.max(pins.length, capacity * 2));

  // While dragging, the dragged pin is drawn at its preview position (which stays put when the guard blocks).
  const rendered = useMemo(() => (drag ? pins.map((p, i) => (i === drag.index ? drag.preview : p)) : pins), [pins, drag]);

  const selectedPin = rendered.find((p) => p.selected);

  // The latest callbacks, for effect cleanups that run long after the render that created them.
  const signals = useRef({ onPinHoverChange, onSelectedPinScreenPos, onPinDragStateChange });
  useLayoutEffect(() => {
    signals.current = { onPinHoverChange, onSelectedPinScreenPos, onPinDragStateChange };
  });
  const cameraPose = useMemo(() => new CameraPoseTracker(), []);
  const hoverReporter = useMemo(() => new PinScreenReporter(), []);
  const selectedReporter = useMemo(() => new PinScreenReporter(), []);

  const project = (pin: ViewportPinMarker): PinScreenPos => ({
    annotationId: pin.id,
    ...projectPinToScreen(pinDisplayPosition(pin, offset), model.matrixWorld, camera, canvasSize),
  });
  const reportHover = (pos: PinScreenPos | null) => {
    const { onPinHoverChange: report } = signals.current;
    if (report && hoverReporter.accept(pos)) report(pos && { annotationId: pos.annotationId, x: pos.x, y: pos.y });
  };
  const reportSelected = (pos: PinScreenPos | null) => {
    const { onSelectedPinScreenPos: report } = signals.current;
    if (report && selectedReporter.accept(pos)) report(pos);
  };

  /** The pin under the pointer. The ref is the truth for event handlers and frames; the state only draws the ring. */
  const hoveredPin = useRef<string | null>(null);
  const [localHoveredPinId, setLocalHoveredPinId] = useState<string | null>(null);
  const setHover = (pin: ViewportPinMarker | null) => {
    const id = pin?.id ?? null;
    if (hoveredPin.current === id) return;
    hoveredPin.current = id;
    setLocalHoveredPinId(id);
    // Never during a drag: the hover is cleared before the drag takes the cursor.
    gl.domElement.style.cursor = id ? 'pointer' : restCursor(bridge.getSnapshot().placementMode);
    reportHover(pin && project(pin));
  };
  const activeHoveredId = localHoveredPinId ?? hoveredPinId ?? null;
  const highlightedPin = activeHoveredId === null ? undefined : rendered.find((p) => p.id === activeHoveredId);

  // Placement mode started, or the hovered pin was deleted: the pointer did not move, so no event says so.
  useEffect(() => {
    if (placementMode || !pins.some((p) => p.id === hoveredPin.current)) setHover(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setHover works on refs only
  }, [placementMode, pins]);
  // R3F sends no pointer-out for a removed mesh: the one replaced when the capacity grows, or on unmount.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- setHover works on refs only
  useEffect(() => () => setHover(null), [capacity]);
  // Unmounted (another model, logout): the host must not keep a popover at the old place.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reportSelected works on refs only
  useEffect(() => () => reportSelected(null), []);

  // Not on the press: hiding the host's popover for the length of a plain click would make it flicker.
  const dragMoved = drag?.moved ?? false;
  useEffect(() => {
    if (!dragMoved) return;
    signals.current.onPinDragStateChange?.(true);
    return () => signals.current.onPinDragStateChange?.(false);
  }, [dragMoved]);

  // Follow the camera, the model and the pins. The reporters drop everything the host does not need to know.
  useFrame(() => {
    const cameraMoved = cameraPose.update(camera);
    if (onSelectedPinScreenPos) reportSelected(selectedPin && !dragMoved ? project(selectedPin) : null);
    if (hoveredPin.current === null) return;
    if (cameraMoved) return setHover(null); // no pointer event says that the pin left the pointer
    const pin = rendered.find((p) => p.id === hoveredPin.current);
    const pos = pin && project(pin);
    if (pos?.visible) reportHover(pos);
    else setHover(null); // it was moved out of view
  });

  useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    if (!mesh.instanceColor || mesh.instanceColor.count < capacity) {
      mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    }
    const { count, dirtyIndices } = layout.sync(rendered, { offset, size });
    if (dirtyIndices.length > 0) {
      mesh.instanceMatrix.array.set(layout.matrices.subarray(0, count * 16));
      mesh.instanceColor.array.set(layout.colors.subarray(0, count * 3));
      const opacity = geometry.getAttribute(PIN_OPACITY_ATTRIBUTE) as InstancedBufferAttribute;
      opacity.array.set(layout.opacities.subarray(0, count));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor.needsUpdate = true;
      opacity.needsUpdate = true;
    }
    mesh.count = count;
    mesh.computeBoundingSphere();
  }, [rendered, offset, size, capacity, layout, geometry]);

  // [B8] At most OCCLUSION_CHECKS_PER_FRAME raycasts per frame, round-robin over all pins.
  useFrame(() => {
    if (rendered.length === 0) return;
    if (!layout.applyOcclusion(scheduler.checkBatch(rendered, model, camera.position, offset))) return;
    const opacity = geometry.getAttribute(PIN_OPACITY_ATTRIBUTE) as InstancedBufferAttribute;
    opacity.array.set(layout.opacities.subarray(0, rendered.length));
    opacity.needsUpdate = true;
  });

  // [B7] Drag a pin over the surface; every step goes through the shared-policy guard.
  useEffect(() => {
    if (!drag) return;
    const element = gl.domElement;
    const ndc = new Vector2();
    const onMove = (e: PointerEvent) => {
      const rect = element.getBoundingClientRect();
      ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      // The pointer may be over the sidebar: a model that goes on past the canvas edge is not a place to drop a pin.
      const overCanvas = Math.abs(ndc.x) <= 1 && Math.abs(ndc.y) <= 1;
      const hit = overCanvas ? raycaster.intersectObject(model, true)[0] : undefined;
      const view = { position: camera.position.toArray(), target: controls.getTarget(new Vector3()).toArray() };
      const pick = hit ? surfacePickFromIntersection(hit, model, view) : null;
      const travel = Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY);
      const decision = pick
        ? drag.session.move({ position: pick.position, normal: pick.normal }, travel)
        : drag.session.moveOffSurface(travel);
      if (!decision) return; // still a click (<= 5 px), the pin was removed, or an open pin is off the model
      interaction.showDecision(drag.session, decision);
      const preview = drag.session.preview();
      setDrag((d) => (d ? { ...d, moved: true, preview: { ...d.preview, ...preview } } : d));
    };
    const onUp = () => {
      // Released within 5 px of the press, R3F still sends a click: it would open the popover.
      if (drag.session.hasStarted) pressCancelled.current = true;
      const end = drag.session.release();
      interaction.end();
      setDrag(null);
      const message = describeDragEnd(end, Boolean(onPinMoveRequested));
      if (message) onNotice?.(message);
      if (end.outcome === 'MOVED' && onPinMoveRequested) {
        const view = { position: camera.position.toArray(), target: controls.getTarget(new Vector3()).toArray() };
        const saved = onPinMoveRequested({
          annotationId: drag.session.annotationId,
          position: end.position,
          normal: end.normal,
          cameraState: cameraStateToModel(view, model),
        });
        void Promise.resolve(saved).then((reply: string | null | void) => {
          if (typeof reply === 'string') onNotice?.(reply);
        });
      }
    };
    const onCancel = () => {
      // pointercancel (touch scroll, focus loss...) or Escape: drop the preview, restore cursor and camera, save nothing.
      drag.session.cancel();
      pressCancelled.current = true;
      interaction.end();
      setDrag(null);
    };
    return attachDragPointerListeners(element, window, { onMove: onMove as (e: Event) => void, onUp, onCancel }, drag.pointerId);
  }, [drag?.session, gl, camera, raycaster, model, controls, interaction, onNotice, onPinMoveRequested]);

  // [B7] A realtime update during the drag (e.g. someone resolves the pin) re-checks the guard.
  useEffect(() => {
    if (!drag) return;
    const index = pins.findIndex((p) => p.id === drag.session.annotationId);
    const latest = pins[index];
    if (!latest) {
      // Deleted by someone else mid-drag: end the drag now, nothing is saved.
      drag.session.revalidate(undefined);
      const message = describeDragEnd(drag.session.release(), Boolean(onPinMoveRequested));
      interaction.end();
      setDrag(null);
      if (message) onNotice?.(message);
      return;
    }
    const decision = drag.session.revalidate(latest);
    interaction.showDecision(drag.session, decision);
    setDrag((d) => (d ? { ...d, index, preview: { ...latest, ...d.session.preview() } } : d));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when pins change during a drag
  }, [pins]);

  return (
    <group matrixAutoUpdate={false} matrix={model.matrixWorld}>
      <instancedMesh
        key={capacity}
        ref={meshRef}
        args={[geometry, material, capacity]}
        renderOrder={10}
        frustumCulled={false}
        onClick={(e) => {
          // [B3] A click on a pin selects it and does not fall through to the surface behind it.
          if (e.delta > CLICK_MOVE_TOLERANCE_PX) return;
          e.stopPropagation();
          if (pressCancelled.current) return;
          const id = e.instanceId === undefined ? undefined : layout.idAt(e.instanceId);
          if (!id) return;
          bridge.emitPinClick(id);
          onCanvasPinClick?.(id);
        }}
        onPointerMove={(e) => {
          if (placementMode || drag || e.buttons !== 0) return setHover(null);
          // Only the nearest of overlapping pins. First, because it sends the pointer-out of the others.
          e.stopPropagation();
          const id = e.instanceId === undefined ? undefined : layout.idAt(e.instanceId);
          setHover(rendered.find((p) => p.id === id) ?? null);
        }}
        onPointerOut={() => setHover(null)}
        onPointerDown={(e) => {
          pressCancelled.current = false;
          const index = e.instanceId ?? -1;
          const pin = pins[index];
          if (!pin || e.button !== 0 || placementMode || drag) return;
          e.stopPropagation();
          setHover(null);
          interaction.press();
          onPinDragStart?.(pin.id); // the save will be based on the version the drag starts from
          setDrag({ index, moved: false, session: new PinDragSession(pin), preview: pin, downX: e.nativeEvent.clientX, downY: e.nativeEvent.clientY, pointerId: e.nativeEvent.pointerId });
        }}
      />
      {selectedPin ? <SelectionHalo pin={selectedPin} offset={offset} size={size} /> : null}
      <HoverRing pin={highlightedPin ?? null} offset={offset} size={size} />
      <PlacementAimMarker aimPickRef={aimPickRef} aiming={aiming} offset={offset} size={size} />
      {pendingPick ? <PendingPickMarker pick={pendingPick} offset={offset} size={size} /> : null}
    </group>
  );
}

const HALO_PULSE = 0.18;
const HALO_PULSE_PERIOD_S = 1.6;

/** Turns a ring to the camera. Its parent carries the model's transform, so that rotation is undone first. */
function faceCamera(ring: Mesh, camera: Camera, parentRotation: Quaternion): void {
  ring.parent?.getWorldQuaternion(parentRotation).invert();
  ring.quaternion.copy(parentRotation).multiply(camera.quaternion);
}

/** Ring around the selected pin, facing the camera. Decoration only: clicks and drags go to the pin under it. */
function SelectionHalo({ pin, offset, size }: { pin: ViewportPinMarker; offset: number; size: number }) {
  const ringRef = useRef<Mesh>(null);
  const parentRotation = useMemo(() => new Quaternion(), []);
  const reducedMotion = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)'), []);
  const ringGeometry = useMemo(() => new RingGeometry(1.35, 1.82, 32), []);
  // forceSinglePass: three.js otherwise draws a transparent double-sided material twice per frame.
  const ringMaterial = useMemo(
    () => new MeshBasicMaterial({ transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, toneMapped: false, side: DoubleSide, forceSinglePass: true }),
    [],
  );
  useEffect(() => retainDisposable(ringGeometry), [ringGeometry]);
  useEffect(() => retainDisposable(ringMaterial), [ringMaterial]);
  useLayoutEffect(() => {
    ringMaterial.color.set(PIN_STATUS_COLORS[pin.status]);
  }, [ringMaterial, pin.status]);

  const baseScale = size * SELECTED_PIN_SCALE;
  useFrame(({ camera, clock }) => {
    const ring = ringRef.current;
    if (!ring) return;
    faceCamera(ring, camera, parentRotation);
    const wave = reducedMotion.matches ? 0 : (1 - Math.cos((clock.elapsedTime * 2 * Math.PI) / HALO_PULSE_PERIOD_S)) / 2;
    ring.scale.setScalar(baseScale * (1 + HALO_PULSE * wave));
  });

  return (
    <mesh
      ref={ringRef}
      geometry={ringGeometry}
      material={ringMaterial}
      position={pinDisplayPosition(pin, offset)}
      scale={baseScale}
      renderOrder={11}
      frustumCulled={false}
      raycast={() => null}
    />
  );
}

/** The ring grows by this much when the pointer enters the pin. */
const HOVER_GROWTH = 0.14;
const HOVER_GROWTH_SPEED = 16;
/** Extra size around a selected pin, so the ring stays outside the pulsing halo. */
const HOVER_SELECTED_SCALE = 1.1;

/**
 * Bright ring around the hovered pin, on a slightly wider dark one that keeps it readable on light models.
 * Decoration only, like the halo. It is hidden instead of unmounted
 * between hovers: disposing the material would make the GPU compile its shader again on the next hover.
 */
function HoverRing({ pin, offset, size }: { pin: ViewportPinMarker | null; offset: number; size: number }) {
  const ringRef = useRef<Mesh>(null);
  /** 0 when the pointer enters a pin, then eases to 1. */
  const growth = useRef(0);
  const parentRotation = useMemo(() => new Quaternion(), []);
  const reducedMotion = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)'), []);
  const ringGeometry = useMemo(() => new RingGeometry(1.32, 1.92, 32), []);
  const ringMaterial = useMemo(
    () => new MeshBasicMaterial({ color: '#e6fff4', transparent: true, opacity: 0.92, depthTest: false, depthWrite: false, toneMapped: false, side: DoubleSide, forceSinglePass: true }),
    [],
  );
  const backingGeometry = useMemo(() => new RingGeometry(1.24, 2.02, 32), []);
  const backingMaterial = useMemo(
    () => new MeshBasicMaterial({ color: '#0b111a', transparent: true, opacity: 0.78, depthTest: false, depthWrite: false, toneMapped: false, side: DoubleSide, forceSinglePass: true }),
    [],
  );
  useEffect(() => retainDisposable(ringGeometry), [ringGeometry]);
  useEffect(() => retainDisposable(ringMaterial), [ringMaterial]);
  useEffect(() => retainDisposable(backingGeometry), [backingGeometry]);
  useEffect(() => retainDisposable(backingMaterial), [backingMaterial]);
  useLayoutEffect(() => {
    growth.current = 0;
  }, [pin?.id]);

  useFrame(({ camera }, delta) => {
    const ring = ringRef.current;
    if (!ring || !pin) return;
    faceCamera(ring, camera, parentRotation);
    growth.current = reducedMotion.matches ? 1 : MathUtils.damp(growth.current, 1, HOVER_GROWTH_SPEED, delta);
    const baseScale = size * (pin.selected ? SELECTED_PIN_SCALE * HOVER_SELECTED_SCALE : 1);
    ring.scale.setScalar(baseScale * (1 + HOVER_GROWTH * growth.current));
  });

  return (
    <mesh
      ref={ringRef}
      geometry={ringGeometry}
      material={ringMaterial}
      position={pin ? pinDisplayPosition(pin, offset) : [0, 0, 0]}
      visible={pin !== null}
      renderOrder={12}
      frustumCulled={false}
      raycast={() => null}
    >
      {/* A child, so it shares the ring's place, rotation, growth and visibility. */}
      <mesh geometry={backingGeometry} material={backingMaterial} renderOrder={11} frustumCulled={false} raycast={() => null} />
    </mesh>
  );
}

/** Colour of a pin that is not saved yet, unlike any status colour. */
const PREVIEW_COLOR = '#92edc2';
const PREVIEW_BACKING_COLOR = '#0b111a';
const PENDING_PULSE = 0.28;
const PENDING_PULSE_PERIOD_S = 1.6;

/** Creates a geometry or material once and frees it after the component is gone. */
function useGpuResource<T extends { dispose(): void }>(create: () => T): T {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- created once per mounted component
  const resource = useMemo(create, []);
  useEffect(() => retainDisposable(resource), [resource]);
  return resource;
}

/** Drawn on top of the model. Transparent even at full opacity: three.js draws opaque objects first, under a glass model. */
function markerMaterial(color: string, opacity: number): MeshBasicMaterial {
  return new MeshBasicMaterial({ color, opacity, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, side: DoubleSide, forceSinglePass: true });
}

/** The point picked for a new pin, while its first comment is typed. Decoration only: never a raycast target. */
function PendingPickMarker({ pick, offset, size }: { pick: PendingPick; offset: number; size: number }) {
  const backingRef = useRef<Mesh>(null);
  const haloRef = useRef<Mesh>(null);
  const parentRotation = useMemo(() => new Quaternion(), []);
  const reducedMotion = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)'), []);
  const coreGeometry = useGpuResource(() => new SphereGeometry(1, 16, 12));
  const coreMaterial = useGpuResource(() => markerMaterial(PREVIEW_COLOR, 1));
  const backingGeometry = useGpuResource(() => new RingGeometry(1.18, 1.95, 32));
  const backingMaterial = useGpuResource(() => markerMaterial(PREVIEW_BACKING_COLOR, 0.85));
  const haloGeometry = useGpuResource(() => new RingGeometry(1.45, 2.25, 32));
  const haloMaterial = useGpuResource(() => markerMaterial(PREVIEW_COLOR, 0.88));

  useFrame(({ camera, clock }) => {
    if (backingRef.current) faceCamera(backingRef.current, camera, parentRotation);
    const halo = haloRef.current;
    if (!halo) return;
    faceCamera(halo, camera, parentRotation);
    const wave = reducedMotion.matches ? 0 : (1 - Math.cos((clock.elapsedTime * 2 * Math.PI) / PENDING_PULSE_PERIOD_S)) / 2;
    halo.scale.setScalar(1 + PENDING_PULSE * wave);
  });

  return (
    <group position={pinDisplayPosition(pick, offset)} scale={size * SELECTED_PIN_SCALE}>
      <mesh ref={backingRef} geometry={backingGeometry} material={backingMaterial} renderOrder={12} frustumCulled={false} raycast={() => null} />
      <mesh ref={haloRef} geometry={haloGeometry} material={haloMaterial} renderOrder={13} frustumCulled={false} raycast={() => null} />
      <mesh geometry={coreGeometry} material={coreMaterial} renderOrder={13} frustumCulled={false} raycast={() => null} />
    </group>
  );
}

interface AimMarkerProps {
  aimPickRef: React.RefObject<PendingPick | null>;
  aiming: boolean;
  offset: number;
  size: number;
}

/**
 * Ghost of the pin a click would place, following the pointer over the surface. It reads the ref in
 * the frame loop, so pointer moves render nothing in React. Hidden, not unmounted, like HoverRing.
 */
function PlacementAimMarker({ aimPickRef, aiming, offset, size }: AimMarkerProps) {
  const markerRef = useRef<Group>(null);
  const ringRef = useRef<Mesh>(null);
  const parentRotation = useMemo(() => new Quaternion(), []);
  const coreGeometry = useGpuResource(() => new SphereGeometry(1, 16, 12));
  const coreMaterial = useGpuResource(() => markerMaterial(PREVIEW_COLOR, 0.72));
  const ringGeometry = useGpuResource(() => new RingGeometry(1.55, 1.95, 32));
  const ringMaterial = useGpuResource(() => markerMaterial(PREVIEW_COLOR, 0.9));
  const backingGeometry = useGpuResource(() => new RingGeometry(1.4, 2.1, 32));
  const backingMaterial = useGpuResource(() => markerMaterial(PREVIEW_BACKING_COLOR, 0.6));

  useFrame(({ camera }) => {
    const marker = markerRef.current;
    if (!marker) return;
    const pick = aiming ? aimPickRef.current : null;
    marker.visible = pick !== null;
    if (!pick) return;
    marker.position.set(...pinDisplayPosition(pick, offset));
    if (ringRef.current) faceCamera(ringRef.current, camera, parentRotation);
  });

  return (
    <group ref={markerRef} visible={false} scale={size}>
      <mesh geometry={coreGeometry} material={coreMaterial} renderOrder={12} frustumCulled={false} raycast={() => null} />
      <mesh ref={ringRef} geometry={ringGeometry} material={ringMaterial} renderOrder={12} frustumCulled={false} raycast={() => null}>
        <mesh geometry={backingGeometry} material={backingMaterial} renderOrder={11} frustumCulled={false} raycast={() => null} />
      </mesh>
    </group>
  );
}
