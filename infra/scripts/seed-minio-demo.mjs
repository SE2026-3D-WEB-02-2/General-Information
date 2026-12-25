#!/usr/bin/env node
/**
 * Generates a deterministic, valid glTF 2.0 binary (.glb) demo mesh (`TurbineHousing_Demo`)
 * for local MinIO / Docker Compose seeding (`infra/seed/turbine_housing_v1.glb`) and
 * optionally uploads it to MinIO/S3 for both legacy in-memory and PostgreSQL UUID model keys.
 *
 * Usage:
 *   node infra/scripts/seed-minio-demo.mjs             # writes infra/seed/turbine_housing_v1.glb
 *   node infra/scripts/seed-minio-demo.mjs --upload    # also uploads to MinIO via S3_ENDPOINT
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEMO_MODEL_STORAGE_KEYS = Object.freeze([
  'models/model-gltf-01/turbine_housing_v1.glb',
  'models/00000000-0000-4000-8000-000000000101/turbine_housing_v1.glb',
]);

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_TYPE_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_TYPE_BIN = 0x004e4942; // 'BIN\0'

/**
 * Builds a deterministic, spec-compliant glTF 2.0 `.glb` containing a 2x2x2 cube
 * centered at [0, 0, 0] with outward CCW face winding, exact unit normals, and PBR material.
 */
export function buildMinimalDemoGlb() {
  // 6 faces * 4 vertices = 24 vertices (outward CCW right-handed winding)
  const positions = new Float32Array([
    // +Z face (normal: 0, 0, 1)
    -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
    // -Z face (normal: 0, 0, -1)
    1, -1, -1, -1, -1, -1, -1, 1, -1, 1, 1, -1,
    // +X face (normal: 1, 0, 0)
    1, -1, 1, 1, -1, -1, 1, 1, -1, 1, 1, 1,
    // -X face (normal: -1, 0, 0)
    -1, -1, -1, -1, -1, 1, -1, 1, 1, -1, 1, -1,
    // +Y face (normal: 0, 1, 0)
    -1, 1, 1, 1, 1, 1, 1, 1, -1, -1, 1, -1,
    // -Y face (normal: 0, -1, 0)
    -1, -1, -1, 1, -1, -1, 1, -1, 1, -1, -1, 1,
  ]);

  const normals = new Float32Array([
    // +Z
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    // -Z
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
    // +X
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0,
    // -X
    -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
    // +Y
    0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
    // -Y
    0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0,
  ]);

  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3,
    4, 5, 6, 4, 6, 7,
    8, 9, 10, 8, 10, 11,
    12, 13, 14, 12, 14, 15,
    16, 17, 18, 16, 18, 19,
    20, 21, 22, 20, 22, 23,
  ]);

  const posBuf = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
  const normBuf = Buffer.from(normals.buffer, normals.byteOffset, normals.byteLength);
  const idxBuf = Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength);

  const rawBin = Buffer.concat([posBuf, normBuf, idxBuf]);
  const binPadLen = (4 - (rawBin.length % 4)) % 4;
  const binChunkData =
    binPadLen === 0 ? rawBin : Buffer.concat([rawBin, Buffer.alloc(binPadLen, 0x00)]);

  const gltfJson = {
    asset: {
      version: '2.0',
      generator: 'spriter-seed-minio-demo',
    },
    scene: 0,
    scenes: [{ name: 'TurbineHousingScene', nodes: [0] }],
    nodes: [{ name: 'TurbineHousing_Demo', mesh: 0 }],
    materials: [
      {
        name: 'MachinedAlloy',
        pbrMetallicRoughness: {
          baseColorFactor: [0.58, 0.67, 0.78, 1.0],
          metallicFactor: 0.35,
          roughnessFactor: 0.55,
        },
      },
    ],
    meshes: [
      {
        name: 'TurbineHousing_Demo',
        primitives: [
          {
            attributes: {
              POSITION: 0,
              NORMAL: 1,
            },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    buffers: [{ byteLength: rawBin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: normBuf.length, target: 34962 },
      {
        buffer: 0,
        byteOffset: posBuf.length + normBuf.length,
        byteLength: idxBuf.length,
        target: 34963,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 24,
        type: 'VEC3',
        min: [-1, -1, -1],
        max: [1, 1, 1],
      },
      {
        bufferView: 1,
        componentType: 5126,
        count: 24,
        type: 'VEC3',
        min: [-1, -1, -1],
        max: [1, 1, 1],
      },
      {
        bufferView: 2,
        componentType: 5123,
        count: 36,
        type: 'SCALAR',
        min: [0],
        max: [23],
      },
    ],
  };

  const rawJson = Buffer.from(JSON.stringify(gltfJson), 'utf8');
  const jsonPadLen = (4 - (rawJson.length % 4)) % 4;
  const jsonChunkData =
    jsonPadLen === 0 ? rawJson : Buffer.concat([rawJson, Buffer.alloc(jsonPadLen, 0x20)]);

  const totalLength = 12 + 8 + jsonChunkData.length + 8 + binChunkData.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(GLB_VERSION, 4);
  header.writeUInt32LE(totalLength, 8);

  const jsonChunkHeader = Buffer.alloc(8);
  jsonChunkHeader.writeUInt32LE(jsonChunkData.length, 0);
  jsonChunkHeader.writeUInt32LE(CHUNK_TYPE_JSON, 4);

  const binChunkHeader = Buffer.alloc(8);
  binChunkHeader.writeUInt32LE(binChunkData.length, 0);
  binChunkHeader.writeUInt32LE(CHUNK_TYPE_BIN, 4);

  return Buffer.concat([header, jsonChunkHeader, jsonChunkData, binChunkHeader, binChunkData]);
}

function encodeRfc3986(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha256Hex(payload) {
  return createHash('sha256').update(payload).digest('hex');
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function signS3PutUrl({ endpoint, bucket, storageKey, accessKey, secretKey, region, byteLength }) {
  const url = new URL(endpoint.replace(/\/$/, ''));
  const basePrefix = url.pathname.replace(/\/$/, '');
  const segments = [bucket, ...storageKey.replace(/^\/+/, '').split('/')].map(encodeRfc3986);
  const canonicalUri = `${basePrefix}/${segments.join('/')}`;
  const iso = new Date().toISOString();
  const dateStamp = iso.slice(0, 10).replaceAll('-', '');
  const timeStamp = iso.slice(11, 19).replaceAll(':', '');
  const amzDate = `${dateStamp}T${timeStamp}Z`;
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const signedHeaders = 'content-length;host';
  const canonicalHeaders = `content-length:${byteLength}\nhost:${url.host}\n`;
  const queryEntries = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', '300'],
    ['X-Amz-SignedHeaders', signedHeaders],
  ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
  ].join('\n');
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');
  return `${url.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function writeDemoGlbSeedFile(
  outPath = path.resolve(import.meta.dirname, '../seed/turbine_housing_v1.glb'),
) {
  const glb = buildMinimalDemoGlb();
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, glb);
  return {
    filePath: outPath,
    byteLength: glb.length,
    sha256: sha256Hex(glb),
  };
}

export async function uploadDemoGlbToMinio(options = {}) {
  const endpoint = options.endpoint ?? process.env.S3_ENDPOINT ?? 'http://localhost:9000';
  const bucket = options.bucket ?? process.env.S3_BUCKET ?? 'models';
  const accessKey = options.accessKey ?? process.env.S3_ACCESS_KEY ?? 'spriter_minio';
  const secretKey = options.secretKey ?? process.env.S3_SECRET_KEY ?? 'spriter_minio_password';
  const region = options.region ?? process.env.S3_REGION ?? 'us-east-1';
  const keys = options.storageKeys ?? DEMO_MODEL_STORAGE_KEYS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  const glb = buildMinimalDemoGlb();
  const uploaded = [];
  for (const storageKey of keys) {
    const putUrl = signS3PutUrl({
      endpoint,
      bucket,
      storageKey,
      accessKey,
      secretKey,
      region,
      byteLength: glb.length,
    });
    const res = await fetchImpl(putUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': String(glb.length),
      },
      body: glb,
    });
    if (!res.ok) {
      throw new Error(`MinIO seed upload failed for "${storageKey}" with HTTP ${res.status}`);
    }
    uploaded.push(storageKey);
  }
  return uploaded;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const result = await writeDemoGlbSeedFile();
  console.log(
    `✔ Wrote demo GLB seed (${result.byteLength} bytes, sha256=${result.sha256}) -> ${result.filePath}`,
  );
  if (process.argv.includes('--upload')) {
    const uploaded = await uploadDemoGlbToMinio();
    console.log(`✔ Uploaded demo GLB to MinIO keys: ${uploaded.join(', ')}`);
  }
}
