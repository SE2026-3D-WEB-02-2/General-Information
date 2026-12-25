import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { PoolConfig } from 'pg';

const { Pool } = pg;

/**
 * Minimal SQL Executor port so PostgreSQL repositories remain decoupled from a specific driver
 * (compatible with `PgSqlExecutor`, `pg.Pool`, or an instrumented transactional test spy).
 */
export interface SqlExecutorPort {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number }>;
  transaction<T>(fn: (tx: SqlExecutorPort) => Promise<T>): Promise<T>;
}

export interface PgQueryResultLike {
  rows: unknown[];
  rowCount: number | null;
}

export interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResultLike>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<PgQueryResultLike>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface PgExecutorOptions {
  connectionString: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  ssl?: PoolConfig['ssl'];
  onPoolError?: (err: Error) => void;
}

function isPgPoolLike(input: PgExecutorOptions | PgPoolLike): input is PgPoolLike {
  return (
    typeof (input as PgPoolLike).query === 'function' &&
    typeof (input as PgPoolLike).connect === 'function' &&
    typeof (input as PgPoolLike).end === 'function'
  );
}

/**
 * Real `pg.Pool`-backed `SqlExecutorPort` implementation with:
 * - Dedicated client checkout (`connect()`) + `BEGIN`/`COMMIT`/`ROLLBACK` + guaranteed `release()`.
 * - Nested transaction support via PostgreSQL `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT`.
 * - Idempotent SQL migration runner (`runMigrations()`) for `apps/api/src/db/migrations/*.sql`.
 * - Idempotent `close()` teardown for clean server/test shutdown.
 */
export class PgSqlExecutor implements SqlExecutorPort {
  private readonly pool: PgPoolLike;
  private closed = false;

  constructor(configOrPool: PgExecutorOptions | PgPoolLike) {
    if (isPgPoolLike(configOrPool)) {
      this.pool = configOrPool;
    } else {
      const poolConfig: PoolConfig = {
        connectionString: configOrPool.connectionString,
        max: configOrPool.max ?? 20,
        idleTimeoutMillis: configOrPool.idleTimeoutMillis ?? 30_000,
        connectionTimeoutMillis: configOrPool.connectionTimeoutMillis ?? 10_000,
        ...(configOrPool.ssl !== undefined ? { ssl: configOrPool.ssl } : {}),
      };
      const pool = new Pool(poolConfig);
      // Prevent idle client disconnects from emitting uncaught EventEmitter 'error' crashes.
      pool.on('error', (err) => {
        if (configOrPool.onPoolError) {
          configOrPool.onPoolError(err);
        }
      });
      this.pool = pool as unknown as PgPoolLike;
    }
  }

  public async query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number }> {
    // Pass no values argument when params are absent/empty so PostgreSQL uses the simple query
    // protocol (required for multi-statement DDL migration files).
    const res =
      params && params.length > 0
        ? await this.pool.query(sql, [...params])
        : await this.pool.query(sql);
    return {
      rows: res.rows as Row[],
      rowCount: res.rowCount ?? 0,
    };
  }

  public async transaction<T>(fn: (tx: SqlExecutorPort) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let began = false;
    let destroyClient = false;
    let savepointCounter = 0;

    const txExecutor: SqlExecutorPort = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<{ rows: Row[]; rowCount: number }> => {
        const res =
          params && params.length > 0
            ? await client.query(sql, [...params])
            : await client.query(sql);
        return {
          rows: res.rows as Row[],
          rowCount: res.rowCount ?? 0,
        };
      },
      transaction: async <NestedT>(nestedFn: (nestedTx: SqlExecutorPort) => Promise<NestedT>) => {
        const sp = `sp_${++savepointCounter}`;
        await client.query(`SAVEPOINT ${sp}`);
        try {
          const nestedResult = await nestedFn(txExecutor);
          await client.query(`RELEASE SAVEPOINT ${sp}`);
          return nestedResult;
        } catch (nestedErr) {
          await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          throw nestedErr;
        }
      },
    };

    try {
      await client.query('BEGIN');
      began = true;
      const result = await fn(txExecutor);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (began) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // If ROLLBACK itself failed, tell pg.Pool to discard this client instead of returning it.
          destroyClient = true;
        }
      }
      throw err;
    } finally {
      if (destroyClient) {
        client.release(true);
      } else {
        client.release();
      }
    }
  }

  /**
   * Executes all `*.sql` migration files in lexicographical order inside individual transactions.
   * All migrations in `apps/api/src/db/migrations/` are written to be idempotent.
   */
  public async runMigrations(
    migrationsDir = path.resolve(import.meta.dirname, 'migrations'),
  ): Promise<string[]> {
    const entries = await readdir(migrationsDir);
    const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort((a, b) => a.localeCompare(b));

    for (const fileName of sqlFiles) {
      const fullPath = path.join(migrationsDir, fileName);
      const sql = await readFile(fullPath, 'utf8');
      if (!sql.trim()) continue;
      await this.transaction(async (tx) => {
        await tx.query(sql);
      });
    }

    return sqlFiles;
  }

  public async ping(): Promise<boolean> {
    const res = await this.query<{ ok: number }>('SELECT 1 AS ok');
    return res.rows[0]?.ok === 1;
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.pool.end();
  }
}
