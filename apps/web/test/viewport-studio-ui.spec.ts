import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { GridHelper, Matrix4, PerspectiveCamera } from 'three';
import { CameraPoseTracker } from '../src/viewport/camera-pose-tracker.ts';
import { type PinScreenPos, PinScreenReporter, projectPinToScreen } from '../src/viewport/pin-projection.ts';
import { retainDisposable } from '../src/viewport/retain-disposable.ts';

const source = fs.readFileSync(new URL('../src/viewport/ModelViewport.tsx', import.meta.url), 'utf8');

/** Source of one top-level function component. */
function component(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}\n', start));
}

describe('Studio look of the 3D viewport: grid, selection halo and controls', () => {
  it('STUDIO-1 the grid, the halo and the hover ring are never raycast targets, so picks and pin drags reach what is under them', () => {
    for (const name of ['ReferenceGrid', 'SelectionHalo', 'HoverRing']) {
      assert.match(component(name), /raycast=\{\(\) => null\}/, name);
    }
  });

  it('STUDIO-2 every GPU resource they create is released through retainDisposable', () => {
    assert.match(component('ReferenceGrid'), /retainDisposable\(grid\)/);
    for (const name of ['SelectionHalo', 'HoverRing']) {
      assert.match(component(name), /retainDisposable\(ringGeometry\)/, name);
      assert.match(component(name), /retainDisposable\(ringMaterial\)/, name);
    }
  });

  it('STUDIO-3 the grid survives the StrictMode remount, then frees its geometry and material once', async () => {
    const grid = new GridHelper(6, 18);
    const disposed: string[] = [];
    grid.geometry.addEventListener('dispose', () => disposed.push('geometry'));
    grid.material.addEventListener('dispose', () => disposed.push('material'));

    retainDisposable(grid)();
    const release = retainDisposable(grid);
    await Promise.resolve();
    assert.deepEqual(disposed, [], 'still on screen');

    release();
    await Promise.resolve();
    assert.deepEqual(disposed.sort(), ['geometry', 'material']);
  });

  it('STUDIO-4 only the reset button of the controls takes the pointer', () => {
    assert.match(source, /const hudFrameStyle[^;]*pointerEvents: 'none'/);
    assert.match(source, /\.viewport-hud__reset\{[^}]*pointer-events:auto/);
  });
});

describe('Viewport without a model, and models of any size (wiring that needs WebGL to run)', () => {
  it('STUDIO-5 without a model URL nothing is fetched and no progress or error is left on screen', () => {
    const viewport = component('ModelViewport');
    const guard = viewport.search(/if \(!modelUrl\) \{\s*dispatch\(\{ type: 'RESET' \}\);\s*return;\s*\}/);
    assert.ok(guard >= 0 && guard < viewport.indexOf('loadModelWithState('));
  });

  it('STUDIO-6 the grid size and its gap below the model follow the model radius', () => {
    const grid = component('ReferenceGrid');
    assert.match(grid, /Math\.max\(extent\.radius \* GRID_SIZE_PER_RADIUS, MIN_GRID_SIZE\)/);
    assert.match(grid, /Math\.max\(extent\.radius \* GRID_GAP_PER_RADIUS, MIN_GRID_GAP\)/);
    assert.match(grid, /extent\.minY - gap/);
    for (const [name, value] of [['GRID_SIZE_PER_RADIUS', '4.5'], ['MIN_GRID_SIZE', '0.2'], ['GRID_GAP_PER_RADIUS', '0.002'], ['MIN_GRID_GAP', '0.0005']]) {
      assert.ok(source.includes(`const ${name} = ${value};`), name);
    }
  });
});

describe('Screen position of a pin, for the anchored popover', () => {
  const size = { width: 800, height: 600 };
  const identity = new Matrix4();
  /** At z = 10 looking at the origin; 90 degrees vertical, so 1 world unit at the origin is 30 px. */
  function cameraAtZ10(): PerspectiveCamera {
    const camera = new PerspectiveCamera(90, size.width / size.height, 0.1, 100);
    camera.position.set(0, 0, 10);
    return camera;
  }
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

  it('PROJ-1 maps to container pixels: origin top-left, y down', () => {
    const centre = projectPinToScreen([0, 0, 0], identity, cameraAtZ10(), size);
    near(centre.x, 400);
    near(centre.y, 300);
    assert.equal(centre.visible, true);
    const upRight = projectPinToScreen([5, 5, 0], identity, cameraAtZ10(), size);
    near(upRight.x, 550);
    near(upRight.y, 150);
  });

  it('PROJ-2 applies the transform of the model', () => {
    const moved = projectPinToScreen([1, 0, 0], new Matrix4().makeTranslation(4, 0, 0), cameraAtZ10(), size);
    near(moved.x, 550);
    near(moved.y, 300);
  });

  it('PROJ-3 uses the camera pose of this frame, even before the renderer updated its matrices', () => {
    const camera = cameraAtZ10();
    projectPinToScreen([0, 0, 0], identity, camera, size);
    camera.position.x = 5;
    near(projectPinToScreen([0, 0, 0], identity, camera, size).x, 250);
  });

  it('PROJ-4 is not visible behind the camera, past the far plane or more than 24 px outside', () => {
    const visible = (x: number, y: number, z: number) => projectPinToScreen([x, y, z], identity, cameraAtZ10(), size).visible;
    assert.equal(visible(0, 0, 20), false, 'behind the camera');
    assert.equal(visible(0, 0, -200), false, 'past the far plane');
    for (const side of [-1, 1]) {
      assert.equal(visible((side * 423) / 30, 0, 0), true, '23 px outside');
      assert.equal(visible((side * 425) / 30, 0, 0), false, '25 px outside');
    }
    assert.equal(visible(0, 323 / 30, 0), true, '23 px above');
    assert.equal(visible(0, 325 / 30, 0), false, '25 px above');
  });

  it('PROJ-5 the host is told only about a new pin, a visibility change or a move of 1.5 px or more', () => {
    const reporter = new PinScreenReporter();
    const at = (x: number, y = 0, over: Partial<PinScreenPos> = {}): PinScreenPos => ({ annotationId: 'a', x, y, visible: true, ...over });
    assert.equal(reporter.accept(at(10)), true, 'first position');
    assert.equal(reporter.accept(at(10)), false, 'unchanged');
    assert.equal(reporter.accept(at(11.4)), false, 'under 1.5 px');
    assert.equal(reporter.accept(at(11.5)), true, 'slow moves add up from the last reported position');
    assert.equal(reporter.accept(at(11.5, 0, { visible: false })), true, 'visibility');
    assert.equal(reporter.accept(at(11.5, 0, { visible: false, annotationId: 'b' })), true, 'another pin');
  });

  it('PROJ-6 "no pin" is reported once', () => {
    const reporter = new PinScreenReporter();
    assert.equal(reporter.accept(null), true);
    assert.equal(reporter.accept(null), false);
    assert.equal(reporter.accept({ annotationId: 'a', x: 0, y: 0, visible: true }), true);
    assert.equal(reporter.accept(null), true);
  });
});

describe('Pin hover and canvas signals (wiring that needs WebGL to run)', () => {
  const pinLayer = component('PinLayer');
  const scene = component('ViewportScene');

  it('HOVER-1 the ring is drawn over the pins and the halo, and its GPU resources outlive a hover', () => {
    const ring = component('HoverRing');
    assert.match(ring, /new RingGeometry\(1\.32, 1\.92, 32\)/);
    assert.match(ring, /renderOrder=\{12\}/);
    assert.match(ring, /visible=\{pin !== null\}/, 'hidden, not unmounted: no shader compile on each hover');
    assert.match(ring, /prefers-reduced-motion/);
  });

  it('HOVER-5 a dark ring sits right behind the bright one, so the hover also shows on light models', () => {
    const ring = component('HoverRing');
    assert.match(ring, /new RingGeometry\(1\.24, 2\.02, 32\)/);
    assert.match(ring, /color: '#0b111a', transparent: true, opacity: 0\.78, depthTest: false/);
    assert.match(ring, /<mesh geometry=\{backingGeometry\} material=\{backingMaterial\} renderOrder=\{11\} frustumCulled=\{false\} raycast=\{\(\) => null\} \/>/);
    assert.match(ring, /retainDisposable\(backingGeometry\)/);
    assert.match(ring, /retainDisposable\(backingMaterial\)/);
  });

  it('HOVER-2 the pin under the pointer wins over the one highlighted by the host', () => {
    assert.match(pinLayer, /localHoveredPinId \?\? hoveredPinId \?\? null/);
  });

  it('HOVER-3 no hover in placement mode, during a drag or with a button held (orbit)', () => {
    assert.match(pinLayer, /if \(placementMode \|\| drag \|\| e\.buttons !== 0\) return setHover\(null\);/);
  });

  it('HOVER-4 the camera moves before the pins are projected, so the popover does not trail by one frame', () => {
    assert.match(scene, /controls\.update\(delta\);\s*\}, -1\);/);
  });

  it('HOVER-6 the pose tracker reports a move or a turn of the camera once, and nothing while it rests', () => {
    const camera = new PerspectiveCamera();
    const tracker = new CameraPoseTracker();
    assert.equal(tracker.update(camera), false, 'nothing to compare the first pose with');
    assert.equal(tracker.update(camera), false, 'at rest');
    camera.position.z = 3;
    assert.equal(tracker.update(camera), true, 'zoom');
    assert.equal(tracker.update(camera), false, 'at rest again');
    camera.rotateY(0.1);
    assert.equal(tracker.update(camera), true, 'turn in place');
    assert.equal(tracker.update(camera), false);
  });

  it('HOVER-7 a camera move under a still pointer clears the hover; the pose is tracked in every frame, also without a hover', () => {
    const update = pinLayer.indexOf('const cameraMoved = cameraPose.update(camera);');
    const bailOut = pinLayer.indexOf('if (hoveredPin.current === null) return;', update);
    assert.ok(update >= 0 && bailOut > update);
    assert.match(pinLayer.slice(bailOut), /^[^\n]*\n\s*if \(cameraMoved\) return setHover\(null\);/);
  });

  it('SIGNAL-1 a click on the model body is reported once, never when a pin was hit or after an orbit', () => {
    const start = scene.indexOf('const onModelClick');
    const handler = scene.slice(start, scene.indexOf('handlePlacementClick(', start));
    assert.match(handler, /event\.delta > CLICK_MOVE_TOLERANCE_PX/);
    assert.match(handler, /event\.intersections\.some\(\(hit\) => hit\.eventObject !== event\.eventObject\)/);
    assert.match(handler, /event\.stopPropagation\(\);.*\s*onCanvasEmptyClick\?\.\(\);/);
  });

  it('SIGNAL-2 only a left click counts as a click on empty space, not the contextmenu of a right-button pan', () => {
    assert.match(source, /event\.type !== 'click'/);
  });

  it('SIGNAL-3 a press counts as a drag only after the 5 px threshold, so a plain click never hides the popover', () => {
    assert.match(pinLayer, /const dragMoved = drag\?\.moved \?\? false;/);
    assert.match(pinLayer, /if \(!dragMoved\) return;\s*signals\.current\.onPinDragStateChange\?\.\(true\);\s*return \(\) => signals\.current\.onPinDragStateChange\?\.\(false\);/);
    assert.match(pinLayer, /reportSelected\(selectedPin && !dragMoved \? project\(selectedPin\) : null\)/);
    assert.match(pinLayer, /setDrag\(\{ index, moved: false,/);
    // Set only after session.move() accepted the travel.
    assert.match(pinLayer, /if \(!decision\) return;[\s\S]*moved: true, preview:/);
  });

  it('SIGNAL-4 a drag released near where it started is not a click on the pin; the next press is judged anew', () => {
    assert.match(pinLayer, /const onUp = \(\) => \{[^}]*if \(drag\.session\.hasStarted\) pressCancelled\.current = true;\s*const end = drag\.session\.release\(\);/);
    assert.match(pinLayer, /if \(pressCancelled\.current\) return;[\s\S]*bridge\.emitPinClick\(id\);/);
    assert.match(pinLayer, /onPointerDown=\{\(e\) => \{\s*pressCancelled\.current = false;/);
  });

  it('SIGNAL-5 outside the canvas there is no surface to drop a pin on, even where the model goes on past its edge', () => {
    assert.match(pinLayer, /const overCanvas = Math\.abs\(ndc\.x\) <= 1 && Math\.abs\(ndc\.y\) <= 1;/);
    assert.match(pinLayer, /const hit = overCanvas \? raycaster\.intersectObject\(model, true\)\[0\] : undefined;/);
  });
});

describe('Preview of a new pin: aim marker before the click, locked marker while the comment is typed', () => {
  const scene = component('ViewportScene');
  const pinLayer = component('PinLayer');
  const pending = component('PendingPickMarker');
  const aim = component('PlacementAimMarker');

  it('PREVIEW-1 the pending pick is an optional prop, typed by the bridge contract, and reaches the pin layer', () => {
    assert.match(source, /import type \{ SurfacePick, ViewportPinMarker \} from '\.\/bridge\.ts';/);
    assert.match(source, /pendingPick\?: Pick<SurfacePick, 'position' \| 'normal'> \| null;/);
    assert.match(component('ModelViewport'), /<ViewportScene[\s\S]*pendingPick=\{pendingPick\}/);
    assert.match(scene, /<PinLayer[\s\S]*\{\.\.\.pinProps\}/);
  });

  it('PREVIEW-2 both markers are in the model-local group of the real pins, at the display position of a real pin', () => {
    const group = pinLayer.slice(pinLayer.indexOf('<group matrixAutoUpdate={false} matrix={model.matrixWorld}>'));
    assert.match(group, /\{pendingPick \? <PendingPickMarker pick=\{pendingPick\} offset=\{offset\} size=\{size\} \/> : null\}/);
    assert.match(group, /<PlacementAimMarker [^>]*offset=\{offset\} size=\{size\} \/>/);
    assert.match(pending, /position=\{pinDisplayPosition\(pick, offset\)\}/);
    assert.match(aim, /pinDisplayPosition\(pick, offset\)/);
  });

  it('PREVIEW-3 no mesh of the markers is a raycast target, so picks, clicks and pin drags pass through', () => {
    for (const [name, body] of [['PendingPickMarker', pending], ['PlacementAimMarker', aim]] as const) {
      const meshes = body.match(/<mesh\b[\s\S]*?raycast=\{\(\) => null\}|<mesh\b/g) ?? [];
      assert.equal(meshes.length, 3, `${name}: core, backing ring, bright ring`);
      for (const mesh of meshes) assert.match(mesh, /raycast=\{\(\) => null\}$/, name);
    }
  });

  it('PREVIEW-4 every geometry and material of the markers is released through retainDisposable', () => {
    assert.match(component('useGpuResource<T extends { dispose(): void }>'), /useEffect\(\(\) => retainDisposable\(resource\), \[resource\]\);/);
    for (const [name, body] of [['PendingPickMarker', pending], ['PlacementAimMarker', aim]] as const) {
      const created = body.match(/new \w*(?:Geometry|Material)\(|markerMaterial\(/g) ?? [];
      const retained = body.match(/useGpuResource\(\(\) => (?:new \w*Geometry|markerMaterial)\(/g) ?? [];
      assert.equal(created.length, 6, `${name}: 3 geometries and 3 materials`);
      assert.equal(retained.length, created.length, `${name}: nothing is created outside useGpuResource`);
    }
  });

  it('PREVIEW-5 the markers are drawn over the model, also over transparent ones', () => {
    const material = component('markerMaterial');
    for (const option of ['transparent: true', 'depthTest: false', 'depthWrite: false', 'toneMapped: false', 'side: DoubleSide', 'forceSinglePass: true']) {
      assert.ok(material.includes(option), option);
    }
  });

  it('PREVIEW-6 the locked marker: mint core, dark backing ring and a halo that pulses unless motion is reduced', () => {
    assert.match(pending, /new SphereGeometry\(1, 16, 12\)/);
    assert.match(pending, /new RingGeometry\(1\.18, 1\.95, 32\)/);
    assert.match(pending, /new RingGeometry\(1\.45, 2\.25, 32\)/);
    assert.match(source, /const PREVIEW_BACKING_COLOR = '#0b111a';/);
    assert.match(pending, /markerMaterial\(PREVIEW_BACKING_COLOR, 0\.85\)/);
    assert.match(pending, /scale=\{size \* SELECTED_PIN_SCALE\}/);
    assert.deepEqual(pending.match(/renderOrder=\{\d+\}/g), ['renderOrder={12}', 'renderOrder={13}', 'renderOrder={13}'], 'backing, halo, core');
    assert.match(pending, /markerMaterial\(PREVIEW_COLOR, 0\.88\)/);
    assert.match(source, /const PREVIEW_COLOR = '#92edc2';/);
    assert.match(source, /const PENDING_PULSE = 0\.28;/);
    assert.match(pending, /prefers-reduced-motion: reduce/);
    assert.match(pending, /reducedMotion\.matches \? 0 :/);
    assert.equal(pending.match(/faceCamera\(/g)?.length, 2, 'both rings face the camera');
  });

  it('PREVIEW-7 aiming moves the marker through a ref: no React render per pointer move', () => {
    const start = scene.indexOf('const onModelPointerMove');
    assert.ok(start >= 0);
    const handler = scene.slice(start, scene.indexOf('\n  };', start));
    assert.match(handler, /aimPickRef\.current =/);
    assert.doesNotMatch(handler, /\bset[A-Z]\w*\(|dispatch\(/);
    assert.match(aim, /useFrame\(/);
    assert.doesNotMatch(aim, /useState|useReducer/);
  });

  it('PREVIEW-8 only the nearest surface counts: the event is stopped before the ref is written, as stopping sends pointer-outs', () => {
    const handler = scene.slice(scene.indexOf('const onModelPointerMove'));
    const stop = handler.indexOf('event.stopPropagation()');
    assert.ok(stop >= 0 && stop < handler.indexOf('aimPickRef.current ='));
  });

  it('PREVIEW-9 the model is raycast on pointer moves only while aiming, and the aim is dropped when that ends', () => {
    assert.match(scene, /const aiming = snapshot\.placementMode && !pendingPick;/);
    assert.match(scene, /onPointerMove=\{aiming \? onModelPointerMove : undefined\}/);
    assert.match(scene, /onPointerOut=\{aiming \? clearAim : undefined\}/);
    assert.match(scene, /useEffect\(\(\) => clearAim, \[aiming, model, clearAim\]\);/);
    assert.match(aim, /const pick = aiming \? aimPickRef\.current : null;/);
    assert.match(aim, /marker\.visible = pick !== null;/);
  });

  it('PREVIEW-10 no aim marker over a pin in front of the surface: a click there selects that pin', () => {
    assert.match(scene, /const pinInFront = event\.intersections\[0\]\?\.eventObject !== event\.eventObject;/);
    assert.match(scene, /aimPickRef\.current = pinInFront\s*\? null/);
  });
});

describe('main.tsx connects the canvas and the workspace', () => {
  const main = fs.readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');

  it('WIRE-1 each side gets the signals of the other', () => {
    for (const prop of [
      'hoveredPinId={sidebarHoveredPinId}',
      'onPinHoverChange={handlePinHoverChange}',
      'onSelectedPinScreenPos={handleSelectedPinScreenPos}',
      'onCanvasPinClick={handleCanvasPinClick}',
      'onCanvasEmptyClick={handleDismissPinPopover}',
      'onPinDragStateChange={handlePinDragStateChange}',
      'hoveredPin={canvasHoveredPin}',
      'onSidebarPinHover={handleSidebarPinHover}',
      'selectedPinScreenPos={selectedPinScreenPos}',
      'pinPopoverOpen={pinPopoverOpen}',
      'onDismissPinPopover={handleDismissPinPopover}',
      'isDraggingPin={isDraggingPin}',
    ]) assert.ok(main.includes(prop), prop);
  });

  it('WIRE-2 placing a pin closes the popover, and a pin clicked meanwhile does not open it for the new pin', () => {
    assert.match(main, /if \(!bridge\.getSnapshot\(\)\.placementMode\) return;\s*setPinPopoverOpen\(false\);\s*setCanvasHoveredPin\(null\);/);
    assert.match(main, /if \(bridge\.getSnapshot\(\)\.placementMode \|\| store\.getPendingPick\(\)\) return;\s*setPinPopoverOpen\(true\);/);
  });

  it('WIRE-5 losing the selection (deleted by someone else, filter, Escape) closes the popover, so the next pin does not open it', () => {
    assert.match(main, /useEffect\(\(\) => store\.subscribe\(\(\) => \{\s*if \(!store\.getSelectedId\(\)\) setPinPopoverOpen\(false\);\s*\}\), \[\]\);/);
  });

  it('WIRE-3 logout and a new model start without overlays of the previous one', () => {
    assert.match(main, /resetPinOverlays\(\);\s*onLogoutReset\(\);/);
    assert.match(main, /resetPinOverlays\(\);\s*onModelUploaded\(model, localObjectUrl\);/);
  });

  it('WIRE-4 the canvas gets the pending pick from the store, so saving or cancelling the form clears its marker', () => {
    assert.match(main, /const pendingPick = useSyncExternalStore\(store\.subscribe, getPendingPick, getPendingPick\);/);
    assert.match(main, /const getPendingPick = \(\) => store\.getPendingPick\(\);/);
    assert.ok(main.includes('pendingPick={pendingPick}'));
  });
});
