import { PostgresAnnotationRepository } from '../modules/annotations/adapters/postgres.repository.ts';
import { PostgresUserRepository } from '../modules/auth/adapters/postgres-user.repository.ts';
import { PostgresModelRepository } from '../modules/models/adapters/postgres-model.repository.ts';
import { PostgresModelRevisionRepository } from '../modules/models/adapters/postgres-revision.repository.ts';
import { type PgExecutorOptions, PgSqlExecutor } from './pg-executor.ts';

export interface CreatePostgresStorageOptions {
  /** PostgreSQL connection URL (e.g. `postgres://spriter:spriter_dev_password@localhost:5432/spriter_dev`). */
  databaseUrl?: string;
  /** Optional pre-created `PgSqlExecutor` (useful in tests or shared pool wiring). */
  executor?: PgSqlExecutor;
  /** Optional `pg.Pool` tuning parameters applied when constructing `PgSqlExecutor` from `databaseUrl`. */
  poolOptions?: Omit<PgExecutorOptions, 'connectionString'>;
  /** Run idempotent SQL migrations from `apps/api/src/db/migrations/*.sql`. Defaults to `true`. */
  runMigrations?: boolean;
  /** Override migrations directory path (defaults to `apps/api/src/db/migrations`). */
  migrationsDir?: string;
  /**
   * Idempotently seed deterministic UUIDv4 dev/test team users and default demo model.
   * Defaults to `false` so production deployments never accidentally seed dev credentials.
   */
  seedDefaults?: boolean;
}

export interface PostgresStorageBundle {
  executor: PgSqlExecutor;
  userRepo: PostgresUserRepository;
  modelRepo: PostgresModelRepository;
  modelRevisionRepo: PostgresModelRevisionRepository;
  annotationRepo: PostgresAnnotationRepository;
  appliedMigrations: string[];
  close: () => Promise<void>;
}

/**
 * Composition factory for the PostgreSQL persistence layer.
 * Instantiates `PgSqlExecutor` + all 4 Postgres repositories (`users`, `models`, `model_revisions`, `annotations`),
 * optionally runs SQL migrations and deterministic UUIDv4 dev seeding, and ensures pool cleanup
 * if initialization fails.
 */
export async function createPostgresStorage(
  options: CreatePostgresStorageOptions,
): Promise<PostgresStorageBundle> {
  const ownsExecutor = !options.executor;
  const trimmedUrl = options.databaseUrl?.trim();
  if (!options.executor && !trimmedUrl) {
    throw new Error('createPostgresStorage requires either a non-empty databaseUrl or an executor.');
  }

  const executor =
    options.executor ??
    new PgSqlExecutor({
      connectionString: trimmedUrl!,
      ...options.poolOptions,
    });

  const userRepo = new PostgresUserRepository(executor);
  const modelRepo = new PostgresModelRepository(executor);
  const modelRevisionRepo = new PostgresModelRevisionRepository(executor);
  const annotationRepo = new PostgresAnnotationRepository(executor, { strictUuidCheck: true });

  try {
    const shouldMigrate = options.runMigrations ?? true;
    const appliedMigrations = shouldMigrate
      ? await executor.runMigrations(options.migrationsDir)
      : [];

    if (options.seedDefaults) {
      // Seed users before models to satisfy FK `models.uploaded_by REFERENCES users(id)`.
      await userRepo.seedDefaultUsers();
      await modelRepo.seedDefaultModel();
    }

    return {
      executor,
      userRepo,
      modelRepo,
      modelRevisionRepo,
      annotationRepo,
      appliedMigrations,
      close: () => executor.close(),
    };
  } catch (err) {
    if (ownsExecutor) {
      await executor.close().catch(() => {});
    }
    throw err;
  }
}
