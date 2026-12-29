import { realpathSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { Server as SocketIoServer } from 'socket.io';
import type { RoomJoinAck, RoomJoinPayload, ServerRealtimeEvent } from '@spriter/shared';
import { type PgSqlExecutor } from './db/pg-executor.ts';
import {
  createPostgresStorage,
  type PostgresStorageBundle,
} from './db/postgres-storage-factory.ts';
import { MAX_API_JSON_BODY_BYTES, SpriterApiApplication } from './http/app-router.ts';
import { type InMemoryAnnotationRepository } from './modules/annotations/adapters/in-memory.repository.ts';
import { type AnnotationRepositoryPort } from './modules/annotations/domain/ports.ts';

function extractSocketToken(handshake: {
  auth?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
}): string {
  const authToken = handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim().length > 0) {
    return authToken.trim().replace(/^Bearer\s+/i, '');
  }
  const authHeader = handshake.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    return authHeader.trim().replace(/^Bearer\s+/i, '');
  }
  return '';
}

export interface StartSpriterServerWithStorageOptions {
  databaseUrl?: string;
  executor?: PgSqlExecutor;
  runMigrations?: boolean;
  migrationsDir?: string;
  seedDefaults?: boolean;
  corsOrigin?: string;
  internalAdminToken?: string;
  recordPublishedHistory?: boolean;
  registerSignalHandlers?: boolean;
}

export async function createRuntimeSpriterApp(
  options?: Omit<StartSpriterServerWithStorageOptions, 'corsOrigin' | 'registerSignalHandlers'>,
): Promise<{
  app: SpriterApiApplication<AnnotationRepositoryPort>;
  storageMode: 'postgres' | 'memory';
  storage?: PostgresStorageBundle;
}> {
  const resolvedDatabaseUrl = (options?.databaseUrl ?? process.env.DATABASE_URL)?.trim();
  const usePostgres = Boolean(options?.executor || resolvedDatabaseUrl);
  const recordPublishedHistory = options?.recordPublishedHistory ?? false;

  if (!usePostgres) {
    const app = new SpriterApiApplication({
      recordPublishedHistory,
      internalAdminToken: options?.internalAdminToken,
    });
    return { app, storageMode: 'memory' };
  }

  const storage = await createPostgresStorage({
    databaseUrl: resolvedDatabaseUrl,
    executor: options?.executor,
    runMigrations: options?.runMigrations ?? true,
    migrationsDir: options?.migrationsDir,
    seedDefaults: options?.seedDefaults ?? process.env.NODE_ENV !== 'production',
  });

  const app = new SpriterApiApplication({
    annotationRepo: storage.annotationRepo,
    userRepo: storage.userRepo,
    modelRepo: storage.modelRepo,
    modelRevisionRepo: storage.modelRevisionRepo,
    recordPublishedHistory,
    internalAdminToken: options?.internalAdminToken,
    onClose: () => storage.close(),
  });

  return { app, storageMode: 'postgres', storage };
}

export function startSpriterHttpServer<
  TAnnotationRepo extends AnnotationRepositoryPort = InMemoryAnnotationRepository,
>(
  port = Number(process.env.PORT ?? 4000),
  options?: { app?: SpriterApiApplication<TAnnotationRepo>; corsOrigin?: string },
) {
  // Disable in-memory event history retention in the live HTTP/Socket.io server to prevent unbounded RAM growth.
  const app = (options?.app ??
    new SpriterApiApplication({
      recordPublishedHistory: false,
    })) as SpriterApiApplication<TAnnotationRepo>;
  // Wildcard CORS ('*') is intended for local development / docker-compose demo;
  // set CORS_ALLOW_ORIGIN explicitly when deploying behind a public origin.
  const corsOrigin = options?.corsOrigin ?? process.env.CORS_ALLOW_ORIGIN ?? '*';

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        res.setHeader('Access-Control-Allow-Origin', corsOrigin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Internal-Token');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const contentLengthHeader = req.headers['content-length']
          ? Number(req.headers['content-length'])
          : 0;
        const contentType = req.headers['content-type'] ?? '';

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_API_JSON_BODY_BYTES) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                errorCode: 'PAYLOAD_TOO_LARGE',
                message: `Request body exceeds ${MAX_API_JSON_BODY_BYTES} bytes. Upload .glb files via presigned URL.`,
              }),
            );
            return;
          }
          chunks.push(buf);
        }

        let parsedBody: unknown = undefined;
        if (chunks.length > 0 && contentType.toLowerCase().includes('application/json')) {
          try {
            parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                errorCode: 'VALIDATION_FAILED',
                message: 'Malformed JSON request body.',
              }),
            );
            return;
          }
        }

        const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        const query: Record<string, string | undefined> = {};
        for (const [k, v] of parsedUrl.searchParams.entries()) {
          query[k] = v;
        }

        const rawInternalToken = req.headers['x-internal-token'];
        const internalToken = Array.isArray(rawInternalToken)
          ? rawInternalToken[0]
          : rawInternalToken;

        const response = await app.handleRequest({
          method: (req.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'DELETE',
          path: parsedUrl.pathname,
          query,
          headers: {
            authorization: req.headers.authorization,
            internalToken,
            contentType,
            contentLength: Math.max(contentLengthHeader, totalBytes),
          },
          body: parsedBody,
        });

        res.writeHead(response.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response.body));
      } catch (err) {
        // Log the path without its query string so tokens or filters never reach the logs.
        console.error(`Unhandled error on ${req.method} ${req.url?.split('?')[0]}:`, err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errorCode: 'INTERNAL_SERVER_ERROR',
              message: 'Unexpected server error while handling request.',
            }),
          );
        } else {
          res.end();
        }
      }
    })();
  });

  // Mount live Socket.io server onto the same HTTP server (`[A7]`).
  // Note: `corsOrigin` defaults to '*' for local dev/docker-compose demo only.
  const io = new SocketIoServer(server, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST'],
    },
  });

  app.realtimeGateway.attachExternalIo(io);

  io.use((socket, next) => {
    void (async () => {
      try {
        const token = extractSocketToken(socket.handshake);
        if (!token) {
          next(new Error('UNAUTHORIZED'));
          return;
        }
        const user = await app.authService.getAuthenticatedUser(token);
        if (!user) {
          next(new Error('UNAUTHORIZED'));
          return;
        }
        socket.data.authToken = token;
        socket.data.user = user;
        next();
      } catch {
        next(new Error('UNAUTHORIZED'));
      }
    })();
  });

  io.on('connection', (socket) => {
    socket.on('room:join', (payload: RoomJoinPayload, ack?: (response: RoomJoinAck) => void) => {
      void (async () => {
        try {
          // Re-validate JWT & user existence on every room:join so expired tokens or deleted users
          // cannot keep switching or rejoining rooms on a long-lived WebSocket connection.
          const token = typeof socket.data.authToken === 'string' ? socket.data.authToken : '';
          let authenticatedUser;
          try {
            authenticatedUser = token
              ? await app.authService.getAuthenticatedUser(token)
              : null;
          } catch {
            ack?.({
              ok: false,
              room: '',
              serverTime: new Date().toISOString(),
              errorCode: 'UNAUTHORIZED',
            });
            return;
          }
          if (!authenticatedUser) {
            for (const joinedRoom of socket.rooms) {
              if (joinedRoom.startsWith('model:')) {
                await socket.leave(joinedRoom);
              }
            }
            ack?.({
              ok: false,
              room: '',
              serverTime: new Date().toISOString(),
              errorCode: 'UNAUTHORIZED',
            });
            return;
          }
          socket.data.user = authenticatedUser;

          if (!payload || typeof payload.modelId !== 'string' || !payload.modelId.trim()) {
            ack?.({
              ok: false,
              room: '',
              serverTime: new Date().toISOString(),
              errorCode: 'MODEL_NOT_FOUND',
            });
            return;
          }

          const catchUpEvents: ServerRealtimeEvent[] = [];
          const ackResult = await app.realtimeGateway.joinModelRoom({
            socketId: socket.id,
            auth: { token },
            payload,
            onCatchUpEvent: (event) => {
              catchUpEvents.push(event);
            },
          });

          if (ackResult.ok) {
            // Leave any previous model room before joining the requested room.
            for (const joinedRoom of socket.rooms) {
              if (joinedRoom.startsWith('model:') && joinedRoom !== ackResult.room) {
                await socket.leave(joinedRoom);
              }
            }
            await socket.join(ackResult.room);
            for (const catchUpEvent of catchUpEvents) {
              socket.emit(catchUpEvent.type, catchUpEvent);
            }
          }

          ack?.(ackResult);
        } catch {
          ack?.({
            ok: false,
            room: '',
            serverTime: new Date().toISOString(),
          });
        }
      })();
    });
  });

  // Start automated 7-day operational audit log purge worker (`[A9]`)
  app.purgeWorker.start();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    app.purgeWorker.stop();
    app.realtimeGateway.attachExternalIo(undefined);
    io.disconnectSockets(true);
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    await app.close();
  };

  server.on('close', () => {
    if (!closed) {
      closed = true;
      app.purgeWorker.stop();
      app.realtimeGateway.attachExternalIo(undefined);
      io.close();
      void app.close().catch(() => {});
    }
  });

  server.listen(port, () => {
    const addr = server.address();
    const listeningPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`🚀 Spriter Backend API + Socket.io listening on http://localhost:${listeningPort}`);
  });

  return { server, app, io, close };
}

/**
 * Bootstraps the Spriter HTTP + Socket.io server with storage selected from `DATABASE_URL`
 * (or injected `PgSqlExecutor`): uses PostgreSQL 16 when configured, and falls back to
 * in-memory repositories when `DATABASE_URL` is unset. Ensures clean pool teardown on `close()`
 * and optional `SIGINT`/`SIGTERM` graceful shutdown.
 */
export async function startSpriterServerWithStorage(
  port = Number(process.env.PORT ?? 4000),
  options?: StartSpriterServerWithStorageOptions,
) {
  const { app, storageMode, storage } = await createRuntimeSpriterApp(options);

  let started: ReturnType<typeof startSpriterHttpServer<AnnotationRepositoryPort>>;
  try {
    started = startSpriterHttpServer(port, {
      app,
      corsOrigin: options?.corsOrigin,
    });
  } catch (err) {
    await app.close().catch(() => {});
    throw err;
  }

  let signalHandlersRemoved = false;
  let onSignal: (() => void) | undefined;

  const removeSignalHandlers = () => {
    if (signalHandlersRemoved || !onSignal) return;
    signalHandlersRemoved = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };

  const close = async (): Promise<void> => {
    removeSignalHandlers();
    // `started.close()` awaits `app.close()`, which invokes `onClose -> storage.close()` exactly once.
    await started.close();
  };

  if (options?.registerSignalHandlers) {
    onSignal = () => {
      void close().then(
        () => process.exit(0),
        (err) => {
          console.error('❌ Error during graceful server shutdown:', err);
          process.exit(1);
        },
      );
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  }

  return {
    ...started,
    storageMode,
    storage,
    close,
  };
}

/**
 * Cross-platform (Windows, macOS, Linux) check for whether this module was launched
 * directly via `node apps/api/src/server.ts` (`npm run dev:api`) rather than imported.
 * Avoids string-concatenating `file://${process.argv[1]}`, which fails on Windows drive
 * paths (`C:\...` vs `file:///C:/...`), drive-letter casing, spaces/Unicode, and symlinks.
 */
export function isDirectExecutionEntrypoint(
  metaUrl: string,
  ...rest: [argv1?: string | null, options?: { platform?: NodeJS.Platform; cwd?: string }]
): boolean {
  const argv1 = rest.length >= 1 ? rest[0] : process.argv[1];
  const options = rest[1];
  if (!argv1) return false;
  const platform = options?.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathImpl = isWin ? path.win32 : path.posix;

  let metaPath: string;
  try {
    metaPath = fileURLToPath(metaUrl, { windows: isWin });
  } catch {
    return false;
  }

  // Only invoke host `realpathSync` when evaluating for the actual host OS.
  const useHostRealpath = platform === process.platform && options?.cwd === undefined;

  let canonicalMetaPath: string;
  if (useHostRealpath) {
    try {
      canonicalMetaPath = realpathSync(metaPath);
    } catch {
      canonicalMetaPath = pathImpl.resolve(metaPath);
    }
  } else {
    canonicalMetaPath = pathImpl.resolve(metaPath);
  }

  let canonicalEntryPath: string;
  if (useHostRealpath) {
    try {
      canonicalEntryPath = realpathSync(argv1);
    } catch {
      canonicalEntryPath = pathImpl.resolve(argv1);
    }
  } else {
    canonicalEntryPath = options?.cwd
      ? pathImpl.resolve(options.cwd, argv1)
      : pathImpl.resolve(argv1);
  }

  if (isWin) {
    return canonicalMetaPath.toLowerCase() === canonicalEntryPath.toLowerCase();
  }

  return canonicalMetaPath === canonicalEntryPath;
}

if (isDirectExecutionEntrypoint(import.meta.url)) {
  void startSpriterServerWithStorage(Number(process.env.PORT ?? 4000), {
    registerSignalHandlers: true,
  })
    .then(({ storageMode }) => {
      console.log(`🗄️  Spriter API storage mode: ${storageMode}`);
    })
    .catch((err) => {
      console.error('❌ Failed to start Spriter Backend API:', err);
      process.exit(1);
    });
}
