import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ViewportErrorBoundary } from '../src/viewport/ViewportErrorBoundary.ts';

describe('The 3D viewer failing (no WebGL, chunk not downloaded) leaves the rest of the page usable', () => {
  it('EB-1 shows the viewer normally, and a message in its place after an error', () => {
    assert.equal(renderToStaticMarkup(createElement(ViewportErrorBoundary, null, 'viewer')), 'viewer');

    const boundary = new ViewportErrorBoundary({ children: 'viewer' });
    boundary.state = ViewportErrorBoundary.getDerivedStateFromError();
    const html = renderToStaticMarkup(boundary.render());
    assert.match(html, /role="alert"/);
    assert.match(html, /Không hiển thị được khung 3D/);
    assert.doesNotMatch(html, /viewer</);
  });

  it('EB-2 the main page wraps the lazy viewer in the boundary', () => {
    const main = fs.readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
    assert.match(main, /<ViewportErrorBoundary>\s*<Suspense[\s\S]*<ModelViewport[\s\S]*<\/Suspense>\s*<\/ViewportErrorBoundary>/);
  });
});
