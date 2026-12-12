import { MeshBasicMaterial } from 'three';

/** Name of the per-instance float attribute holding each pin's opacity (1, or 0.25 when occluded). */
export const PIN_OPACITY_ATTRIBUTE = 'instanceOpacity';

function replaceOnce(source: string, anchor: string, replacement: string): string {
  if (!source.includes(anchor)) throw new Error(`pin material: shader anchor not found: ${anchor}`);
  return source.replace(anchor, replacement);
}

/**
 * Adds a per-instance opacity to MeshBasicMaterial's shader, so occluded pins can fade (#13)
 * while all pins stay in one InstancedMesh, i.e. one draw call (#18).
 */
export function patchPinShader(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = replaceOnce(
    shader.vertexShader,
    '#include <common>',
    `#include <common>\nattribute float ${PIN_OPACITY_ATTRIBUTE};\nvarying float vInstanceOpacity;`,
  );
  shader.vertexShader = replaceOnce(
    shader.vertexShader,
    '#include <begin_vertex>',
    `#include <begin_vertex>\n\tvInstanceOpacity = ${PIN_OPACITY_ATTRIBUTE};`,
  );
  shader.fragmentShader = replaceOnce(shader.fragmentShader, '#include <common>', '#include <common>\nvarying float vInstanceOpacity;');
  shader.fragmentShader = replaceOnce(
    shader.fragmentShader,
    'vec4 diffuseColor = vec4( diffuse, opacity );',
    'vec4 diffuseColor = vec4( diffuse, opacity * vInstanceOpacity );',
  );
}

/** Pins are drawn on top of the model (depthTest off) so an occluded pin is still visible, faded. */
export function createPinMaterial(): MeshBasicMaterial {
  const material = new MeshBasicMaterial({ transparent: true, depthTest: false, toneMapped: false });
  material.onBeforeCompile = (shader) => patchPinShader(shader);
  material.customProgramCacheKey = () => 'spriter-pin-instance-opacity';
  return material;
}
