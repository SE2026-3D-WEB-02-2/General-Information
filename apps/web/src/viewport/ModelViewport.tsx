import { Canvas, type ThreeEvent, useFrame, useThree } from '@react-three/fiber';
import CameraControls from 'camera-controls';
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import {
  Box3,
  DynamicDrawUsage,
  type Group,
  InstancedBufferAttribute,
  type InstancedMesh,
  type Intersection,
  Matrix4,
  type PerspectiveCamera,
  Quaternion,
  Raycaster,
  Sphere,
  SphereGeometry,
  Spherical,
  Vector2,
  Vector3,
  Vector4,
} from 'three';
import type { ViewportPinMarker } from './bridge.ts';
import { computeCameraFraming } from './camera-framing.ts';
import { focusCameraWithControls } from './camera-focus.ts';
import { disposeModel, ModelHolder } from './model-dispose.ts';
import { initialModelLoadState, modelLoadReducer } from './model-load-state.ts';
import { loadModelWithState } from './model-loader.ts';
import { OCCLUSION_CHECKS_PER_FRAME, OcclusionScheduler } from './occlusion-scheduler.ts';
import { DragInteraction } from './drag-interaction.ts';
import { attachDragPointerListeners } from './drag-pointer-listeners.ts';
import { describeDragEnd, PinDragSession, type PinMoveRequest } from './pin-drag-session.ts';
import { PinInstanceLayout } from './pin-instances.ts';
import { createPinMaterial, PIN_OPACITY_ATTRIBUTE } from './pin-material.ts';
import { pinMarkerSize, pinSurfaceOffset } from './pin-presentation.ts';
import { retainDisposable } from './retain-disposable.ts';
import { CLICK_MOVE_TOLERANCE_PX, cameraStateToModel, cameraStateToWorld, placementPickFromClick, surfacePickFromIntersection } from './surface-pick.ts';
import { boundsFromObject, prepareModelForRaycast } from './three-model.ts';
import type { ThreeViewportBridge } from './ThreeViewportBridge.ts';

CameraControls.install({ THREE: { Vector2, Vector3, Vector4, Quaternion, Matrix4, Spherical, Box3, Sphere, Raycaster } });

export interface ModelViewportProps {
  bridge: ThreeViewportBridge;
  /** .glb URL, e.g. the presigned GET URL (`downloadUrl`) from GET /api/v1/models/:id. */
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
  /** Test/dev hook to replace fetch. */
  fetchImpl?: typeof fetch;
  className?: string;
}

/**
 * 3D viewport (Stream B). Glue only: every rule and number lives in a tested module
 * (model-load-state, surface-pick, camera-framing, camera-focus, pin-instances, occlusion-scheduler).
 */
export function ModelViewport({ bridge, modelUrl, urlRefreshCount, onRequestNewUrl, onNotice, onPinMoveRequested, onPinDragStart, fetchImpl, className }: ModelViewportProps) {
  const [load, dispatch] = useReducer(modelLoadReducer, initialModelLoadState);
  const [model, setModel] = useState<Group | null>(null);
  const holder = useMemo(() => new ModelHolder(), []);
  const loadCounter = useRef(0);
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

  return (
    <div className={className} style={{ position: 'relative', width: '100%', height: '100%', minHeight: 320 }} data-testid="model-viewport">
      <Canvas camera={{ fov: 50, near: 0.01, far: 1000, position: [3, 3, 3] }} dpr={[1, 2]} gl={{ antialias: true }}>
        <color attach="background" args={['#1d1f24']} />
        <hemisphereLight args={['#ffffff', '#444444', 2.2]} />
        <directionalLight position={[5, 10, 7]} intensity={1.6} />
        {model ? <ViewportScene model={model} bridge={bridge} onNotice={notify} onPinMoveRequested={onPinMoveRequested} onPinDragStart={onPinDragStart} /> : null}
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
    </div>
  );
}

const NOTICE_MS = 4000;

const overlayStyle: React.CSSProperties = {
  position: 'absolute',
  left: 12,
  // The host sets these when it draws its own bars over the top and bottom of the viewport.
  bottom: 'var(--viewport-inset-bottom, 12px)',
  padding: '6px 10px',
  borderRadius: 6,
  background: 'rgba(0,0,0,0.65)',
  color: '#fff',
  font: '13px system-ui, sans-serif',
};

interface SceneProps {
  model: Group;
  bridge: ThreeViewportBridge;
  onNotice?: (message: string) => void;
  onPinMoveRequested?: (move: PinMoveRequest) => void;
  onPinDragStart?: (annotationId: string) => void;
}

function ViewportScene({ model, bridge, onNotice, onPinMoveRequested, onPinDragStart }: SceneProps) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const gl = useThree((s) => s.gl);
  const size = useThree((s) => s.size);
  // Created without a DOM element and connected in an effect: under StrictMode React runs effect
  // cleanups once after mount, and dispose() in a cleanup would leave the controls disconnected.
  const controls = useMemo(() => new CameraControls(camera), [camera]);
  const [radius, setRadius] = useState(1);
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.getSnapshot);

  useEffect(() => {
    controls.connect(gl.domElement);
    return () => controls.disconnect();
  }, [controls, gl]);
  useFrame((_, delta) => {
    controls.update(delta);
  });

  // [B1] Frame once per model. Pin updates and resizes never re-frame (B6: no camera reset).
  useLayoutEffect(() => {
    const framing = computeCameraFraming(boundsFromObject(model), { fovDeg: camera.fov, aspect: size.width / Math.max(size.height, 1) });
    camera.near = framing.near;
    camera.far = framing.far;
    camera.updateProjectionMatrix();
    controls.minDistance = framing.minDistance;
    controls.maxDistance = framing.maxDistance;
    void controls.setLookAt(...framing.position, ...framing.target, false);
    setRadius(framing.radius);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally only when the model changes
  }, [model, controls]);

  // [B4] focusCamera(cameraState) -> setLookAt(..., true); cameraState is model-local.
  useEffect(
    () => bridge.attachCameraDriver((state) => void focusCameraWithControls(controls, cameraStateToWorld(state, model))),
    [bridge, controls, model],
  );

  useEffect(() => {
    gl.domElement.style.cursor = restCursor(snapshot.placementMode);
  }, [gl, snapshot.placementMode]);

  // [B2] A real click (not an orbit drag) on the mesh in placement mode -> SurfacePick in model-local space.
  const onModelClick = (event: ThreeEvent<MouseEvent>) => {
    if (!snapshot.placementMode) return;
    event.stopPropagation();
    const pick = placementPickFromClick({
      placementMode: snapshot.placementMode,
      pointerMovePx: event.delta,
      hit: event as unknown as Intersection,
      modelRoot: model,
      camera: { position: camera.position.toArray(), target: controls.getTarget(new Vector3()).toArray() },
    });
    if (!pick) return; // orbit drag, not a click
    if (!bridge.emitSurfacePick(pick)) onNotice?.('Không đặt được pin tại điểm này.');
  };

  return (
    <>
      <primitive object={model} onClick={onModelClick} />
      <PinLayer
        model={model}
        bridge={bridge}
        pins={snapshot.pins}
        placementMode={snapshot.placementMode}
        radius={radius}
        controls={controls}
        onNotice={onNotice}
        onPinMoveRequested={onPinMoveRequested}
        onPinDragStart={onPinDragStart}
      />
    </>
  );
}

function restCursor(placementMode: boolean): string {
  return placementMode ? 'crosshair' : '';
}

interface PinLayerProps {
  model: Group;
  bridge: ThreeViewportBridge;
  pins: ReadonlyArray<ViewportPinMarker>;
  placementMode: boolean;
  radius: number;
  controls: CameraControls;
  onNotice?: (message: string) => void;
  onPinMoveRequested?: (move: PinMoveRequest) => void;
  onPinDragStart?: (annotationId: string) => void;
}

interface DragState {
  index: number;
  session: PinDragSession;
  preview: ViewportPinMarker;
  /** Pointer-down point in client pixels: the drag starts only after more than 5 px of travel. */
  downX: number;
  downY: number;
  /** The pointer that started the drag; other fingers are ignored. */
  pointerId: number;
}

/** [B3][B7][B8] All pins in one InstancedMesh (one draw call), drawn on top of the model, faded when occluded, draggable. */
function PinLayer({ model, bridge, pins, placementMode, radius, controls, onNotice, onPinMoveRequested, onPinDragStart }: PinLayerProps) {
  const camera = useThree((s) => s.camera);
  const gl = useThree((s) => s.gl);
  const raycaster = useThree((s) => s.raycaster);
  const [drag, setDrag] = useState<DragState | null>(null);
  /** The current press was cancelled (Escape): the click the browser sends on release must not select the pin. */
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
      const hit = raycaster.intersectObject(model, true)[0];
      if (!hit) return;
      const pick = surfacePickFromIntersection(hit, model, { position: camera.position.toArray(), target: controls.getTarget(new Vector3()).toArray() });
      if (!pick) return;
      const travel = Math.hypot(e.clientX - drag.downX, e.clientY - drag.downY);
      const decision = drag.session.move({ position: pick.position, normal: pick.normal }, travel);
      if (!decision) return; // still a click (<= 5 px), or the pin was removed
      interaction.showDecision(drag.session, decision);
      const preview = drag.session.preview();
      setDrag((d) => (d ? { ...d, preview: { ...d.preview, ...preview } } : d));
    };
    const onUp = () => {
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
          if (id) bridge.emitPinClick(id);
        }}
        onPointerDown={(e) => {
          pressCancelled.current = false;
          const index = e.instanceId ?? -1;
          const pin = pins[index];
          if (!pin || e.button !== 0 || placementMode || drag) return;
          e.stopPropagation();
          interaction.press();
          onPinDragStart?.(pin.id); // the save will be based on the version the drag starts from
          setDrag({ index, session: new PinDragSession(pin), preview: pin, downX: e.nativeEvent.clientX, downY: e.nativeEvent.clientY, pointerId: e.nativeEvent.pointerId });
        }}
      />
    </group>
  );
}
