import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('../src/features/annotations/collaboration.css').replace(/\/\*[\s\S]*?\*\//g, '');
const workspace = read('../src/features/annotations/CollaborationWorkspace.tsx');
const modelViewport = read('../src/viewport/ModelViewport.tsx');

/** Last value of a property over every top-level rule whose selector list contains the selector. */
function lastValue(selector: string, property: string): string | undefined {
  let value: string | undefined;
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors!.split(',').some((s) => s.trim() === selector)) continue;
    for (const declaration of body!.split(';')) {
      const [name, ...rest] = declaration.split(':');
      if (name!.trim() === property) value = rest.join(':').trim();
    }
  }
  return value;
}

describe('Layers of the 3D viewer area: canvas below the topline and footer (#50, UI-06)', () => {
  it('UI06-1 the bars are above the canvas, and the order is defined only in the stylesheet', () => {
    const canvas = Number(lastValue('.viewer__canvas', 'z-index'));
    assert.ok(canvas >= 1, 'above the decorative .viewer::after ring');
    for (const bar of ['.viewer__topline', '.viewer__footer']) {
      assert.ok(Number(lastValue(bar, 'z-index')) > canvas, bar);
    }
    assert.match(workspace, /<div className="viewer__canvas">/, 'no inline z-index');
  });

  it('UI06-2 the bars let the pointer through, so orbit, click and pin drag work under them', () => {
    for (const bar of ['.viewer__topline', '.viewer__footer']) {
      assert.equal(lastValue(bar, 'pointer-events'), 'none', bar);
    }
  });

  it('UI06-3 the viewport messages are placed clear of the bars', () => {
    for (const side of ['top', 'bottom']) {
      const name = `--viewport-inset-${side}`;
      assert.ok(parseInt(lastValue('.viewer__canvas', name) ?? '0', 10) > 12, name);
      assert.ok(modelViewport.includes(`var(${name}, 12px)`), name);
    }
  });
});
