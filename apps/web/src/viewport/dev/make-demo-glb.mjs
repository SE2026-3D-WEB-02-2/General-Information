#!/usr/bin/env node
// Generates demo-model.glb for the Stream B viewport dev page.
// Deliberately off-centre (root translation) with a non-uniformly scaled child, so the page
// exercises B1 framing without re-centring and B2 model-local picks under node transforms.
// Usage: node apps/web/src/viewport/dev/make-demo-glb.mjs [--heavy N]
//   --heavy N  adds an N x N quad terrain (2*N*N triangles) and writes demo-heavy.glb instead (for B8 FPS checks)
import fs from 'node:fs';
import path from 'node:path';

function box(sx, sy, sz) {
  const faces = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [0, 0, -1], [1, 0, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const pos = [];
  const nor = [];
  const idx = [];
  const half = [sx / 2, sy / 2, sz / 2];
  for (const [n, u, v] of faces) {
    const base = pos.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      for (let k = 0; k < 3; k++) pos.push((n[k] + u[k] * a + v[k] * b) * half[k]);
      nor.push(...n);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { pos, nor, idx };
}

const heavyArg = process.argv.indexOf('--heavy');
const heavyN = heavyArg >= 0 ? Number(process.argv[heavyArg + 1] ?? 300) : 0;

function terrain(n, sizeX, sizeZ) {
  const pos = [];
  const nor = [];
  const idx = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const x = (i / n - 0.5) * sizeX;
    const z = (j / n - 0.5) * sizeZ;
    pos.push(x, 0.02 * Math.sin(i * 0.7) * Math.cos(j * 0.5), z);
    nor.push(0, 1, 0);
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i;
    idx.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
  }
  return { pos, nor, idx };
}

const meshes = [
  { name: 'Base_Plinth', geo: box(6, 0.4, 4) },
  { name: 'Body_Tower', geo: box(1.2, 3, 1.2) },
  { name: 'Roof_Wing', geo: box(1, 0.2, 1) },
];
if (heavyN > 0) meshes.push({ name: 'Terrain_Heavy', geo: terrain(heavyN, 5.8, 3.8) });

const chunks = [];
const bufferViews = [];
const accessors = [];
let byteOffset = 0;
function addView(typed, target) {
  const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
  const pad = (4 - (bytes.length % 4)) % 4;
  chunks.push(bytes, Buffer.alloc(pad));
  bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length, target });
  byteOffset += bytes.length + pad;
  return bufferViews.length - 1;
}

const gltfMeshes = meshes.map(({ name, geo }) => {
  const p = new Float32Array(geo.pos);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], p[i + k]);
    max[k] = Math.max(max[k], p[i + k]);
  }
  const pa = accessors.push({ bufferView: addView(p, 34962), componentType: 5126, count: p.length / 3, type: 'VEC3', min, max }) - 1;
  const na = accessors.push({ bufferView: addView(new Float32Array(geo.nor), 34962), componentType: 5126, count: p.length / 3, type: 'VEC3' }) - 1;
  const big = p.length / 3 > 65535;
  const ia = accessors.push({ bufferView: addView(big ? new Uint32Array(geo.idx) : new Uint16Array(geo.idx), 34963), componentType: big ? 5125 : 5123, count: geo.idx.length, type: 'SCALAR' }) - 1;
  return { name, primitives: [{ attributes: { POSITION: pa, NORMAL: na }, indices: ia, material: 0 }] };
});

const gltf = {
  asset: { version: '2.0', generator: 'spriter stream-b make-demo-glb' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [
    { name: 'DemoModel_Root', translation: [12, 0, -8], children: heavyN > 0 ? [1, 2, 4] : [1, 2] },
    { name: 'Base_Plinth', mesh: 0, translation: [0, 0.2, 0] },
    { name: 'Body_Tower', mesh: 1, translation: [1.5, 1.9, 0], children: [3] },
    { name: 'Roof_Wing', mesh: 2, translation: [0, 1.6, 0], rotation: [0, 0.3826834, 0, 0.9238795], scale: [2.5, 1, 0.8] },
    ...(heavyN > 0 ? [{ name: 'Terrain_Heavy', mesh: 3, translation: [0, 0.41, 0] }] : []),
  ],
  meshes: gltfMeshes,
  materials: [{ name: 'Clay', pbrMetallicRoughness: { baseColorFactor: [0.78, 0.76, 0.72, 1], metallicFactor: 0, roughnessFactor: 0.8 } }],
  accessors,
  bufferViews,
  buffers: [{ byteLength: byteOffset }],
};

const json = Buffer.from(JSON.stringify(gltf));
const jsonPadded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const bin = Buffer.concat(chunks);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonPadded.length + 8 + bin.length, 8);
const jsonHeader = Buffer.alloc(8);
jsonHeader.writeUInt32LE(jsonPadded.length, 0);
jsonHeader.writeUInt32LE(0x4e4f534a, 4);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(bin.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);

const out = heavyN > 0 ? path.join(import.meta.dirname, 'demo-heavy.glb') : path.join(import.meta.dirname, '..', 'assets', 'demo-model.glb');
fs.writeFileSync(out, Buffer.concat([header, jsonHeader, jsonPadded, binHeader, bin]));
console.log(`wrote ${out} (${fs.statSync(out).size} bytes)`);
