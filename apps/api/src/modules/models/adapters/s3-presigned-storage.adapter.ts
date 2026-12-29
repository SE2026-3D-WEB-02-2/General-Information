import { createHash, createHmac } from 'node:crypto';
import {
  type InternalDbModelRecord,
  type ModelRepositoryPort,
  type ObjectStoragePresignerPort,
  type UploadedObjectVerificationResult,
} from '../domain/ports.ts';

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha256Hex(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = iso.slice(0, 10).replaceAll('-', '');
  const timeStamp = iso.slice(11, 19).replaceAll(':', '');
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

/**
 * Generates standard AWS Signature Version 4 (SigV4) path-style presigned PUT/GET URLs
 * compatible with MinIO (infra/docker-compose.yml) and S3-compatible object stores.
 * Defaults align directly with `infra/docker-compose.yml` (`models` bucket, `spriter_minio`).
 */
export class S3CompatiblePresignerAdapter implements ObjectStoragePresignerPort {
  private readonly endpointBaseUrl: string;
  private readonly bucketName: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly nowFn: () => Date;
  private readonly verifyUploads: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(
    endpointBaseUrl = process.env.S3_ENDPOINT ?? 'http://localhost:9000',
    bucketName = process.env.S3_BUCKET ?? 'models',
    secretAccessKey = process.env.S3_SECRET_KEY ?? 'spriter_minio_password',
    accessKeyId = process.env.S3_ACCESS_KEY ?? 'spriter_minio',
    region = process.env.S3_REGION ?? 'us-east-1',
    nowFn: () => Date = () => new Date(),
    options?: { verifyUploads?: boolean; fetchImpl?: typeof fetch },
  ) {
    this.endpointBaseUrl = endpointBaseUrl.replace(/\/$/, '');
    this.bucketName = bucketName;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.region = region;
    this.nowFn = nowFn;
    this.verifyUploads = options?.verifyUploads ?? process.env.VERIFY_S3_UPLOADS === 'true';
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private createSigV4PresignedUrl(
    method: 'PUT' | 'GET' | 'HEAD',
    storageKey: string,
    expiresInSeconds: number,
    extraSignedHeaders: Readonly<Record<string, string>> = {},
  ): string {
    const endpoint = new URL(this.endpointBaseUrl);
    const basePrefix = endpoint.pathname.replace(/\/$/, '');
    const pathSegments = [
      ...(this.bucketName ? [this.bucketName] : []),
      ...storageKey.replace(/^\/+/, '').split('/'),
    ];
    const encodedSegments = pathSegments.map(encodeRfc3986);
    const canonicalUri = `${basePrefix}/${encodedSegments.join('/')}`;

    const clampedExpires = Math.max(1, Math.min(604_800, Math.floor(expiresInSeconds)));
    const { amzDate, dateStamp } = formatAmzDate(this.nowFn());
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const headerMap = new Map<string, string>();
    for (const [rawKey, rawValue] of Object.entries(extraSignedHeaders)) {
      headerMap.set(rawKey.trim().toLowerCase(), rawValue.trim());
    }
    headerMap.set('host', endpoint.host);

    const sortedHeaders = Array.from(headerMap.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const signedHeaders = sortedHeaders.map(([k]) => k).join(';');
    const canonicalHeaders = sortedHeaders.map(([k, v]) => `${k}:${v}\n`).join('');

    const queryEntries: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.accessKeyId}/${credentialScope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(clampedExpires)],
      ['X-Amz-SignedHeaders', signedHeaders],
    ];
    queryEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const canonicalQueryString = queryEntries
      .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
      .join('&');

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD',
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    return `${endpoint.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  }

  /**
   * Signs `content-length` alongside `host` so MinIO/S3 rejects uploads whose actual byte size
   * differs from the reserved `fileSize` (`403 SignatureDoesNotMatch`), while remaining
   * compatible with standard browser `XMLHttpRequest.send(file)` (`UNSIGNED-PAYLOAD` is used
   * because the browser uploader only sets `Content-Type`, not `x-amz-checksum-sha256`).
   */
  public async createPresignedPutUrl(params: {
    storageKey: string;
    fileSize: number;
    fileHash: string;
    expiresInSeconds: number;
  }): Promise<string> {
    const extraHeaders: Record<string, string> =
      Number.isInteger(params.fileSize) && params.fileSize > 0
        ? { 'content-length': String(params.fileSize) }
        : {};
    return this.createSigV4PresignedUrl(
      'PUT',
      params.storageKey,
      params.expiresInSeconds,
      extraHeaders,
    );
  }

  public async createPresignedGetUrl(params: {
    storageKey: string;
    expiresInSeconds: number;
  }): Promise<string> {
    return this.createSigV4PresignedUrl('GET', params.storageKey, params.expiresInSeconds);
  }

  public async verifyUploadedObject(
    storageKey: string,
  ): Promise<UploadedObjectVerificationResult> {
    if (!this.verifyUploads) {
      return { exists: true };
    }

    const headUrl = this.createSigV4PresignedUrl('HEAD', storageKey, 60);
    let headRes: Response;
    try {
      headRes = await this.fetchImpl(headUrl, { method: 'HEAD' });
    } catch {
      return { exists: false };
    }

    if (!headRes.ok) {
      return { exists: false };
    }

    const rawLength = headRes.headers.get('content-length');
    const parsedLength = rawLength !== null ? Number(rawLength) : NaN;
    const contentLength =
      Number.isInteger(parsedLength) && parsedLength >= 0 ? parsedLength : undefined;

    let magicHex: string | undefined = undefined;
    if (storageKey.toLowerCase().endsWith('.glb')) {
      // Fail closed: an unreadable header stays '' and never matches the glTF magic, so confirm is
      // rejected (and can be retried) instead of skipping the check.
      magicHex = '';
      const getUrl = this.createSigV4PresignedUrl('GET', storageKey, 60);
      try {
        const rangeRes = await this.fetchImpl(getUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-3' },
        });
        if (rangeRes.ok) {
          const buf = Buffer.from(await rangeRes.arrayBuffer());
          magicHex = buf.subarray(0, 4).toString('hex');
        }
      } catch {
        // Keep magicHex = '' (see above).
      }
    }

    return {
      exists: true,
      ...(contentLength !== undefined ? { contentLength } : {}),
      ...(magicHex !== undefined ? { magicHex } : {}),
    };
  }
}

export class InMemoryModelRepository implements ModelRepositoryPort {
  private readonly store = new Map<string, InternalDbModelRecord>([
    [
      'model-gltf-01',
      {
        id: 'model-gltf-01',
        name: 'turbine_housing_v1.glb',
        storage_key: 'models/model-gltf-01/turbine_housing_v1.glb',
        file_size: 14_520_832,
        file_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        status: 'READY',
        uploaded_by: 'user-lead-nekover2',
        created_at: '2026-10-25T00:00:00.000Z',
      },
    ],
  ]);

  private readonly onModelReadyCallback?: (model: {
    id: string;
    name: string;
    fileHash: string;
  }) => void;

  constructor(
    onModelReadyCallback?: (model: { id: string; name: string; fileHash: string }) => void,
  ) {
    this.onModelReadyCallback = onModelReadyCallback;
  }

  public async findById(id: string): Promise<InternalDbModelRecord | undefined> {
    return this.store.get(id);
  }

  public async listAll(): Promise<InternalDbModelRecord[]> {
    return Array.from(this.store.values());
  }

  public async save(record: InternalDbModelRecord): Promise<void> {
    this.store.set(record.id, structuredClone(record));
    if (record.status === 'READY' && this.onModelReadyCallback) {
      this.onModelReadyCallback({
        id: record.id,
        name: record.name,
        fileHash: record.file_hash,
      });
    }
  }
}
