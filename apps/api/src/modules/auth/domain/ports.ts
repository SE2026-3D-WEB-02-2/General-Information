import { type UserRole } from '@spriter/shared';

export interface InternalDbUserRecord {
  id: string;
  email: string;
  name: string;
  avatar_url?: string;
  role: UserRole;
  password_hash: string;
  created_at: string;
}

/**
 * Typed persistence error raised when a repository enforces UNIQUE on `users.email`
 * (PostgreSQL `23505`, or the equivalent in-memory check).
 * Exposes both domain-friendly `code` (`EMAIL_ALREADY_EXISTS`) and `pgCode` (`23505`) so
 * AuthService can convert concurrent duplicate-registration races into HTTP 409 cleanly.
 */
export class DuplicateUserEmailError extends Error {
  public readonly code = 'EMAIL_ALREADY_EXISTS' as const;
  public readonly pgCode = '23505' as const;
  public readonly email: string;

  constructor(email: string, cause?: unknown) {
    super(`Email "${email}" is already registered.`, { cause });
    this.name = 'DuplicateUserEmailError';
    this.email = email;
  }
}

export interface UserRepositoryPort {
  findByEmail(email: string): Promise<InternalDbUserRecord | undefined>;
  findById(id: string): Promise<InternalDbUserRecord | undefined>;
  insert(user: InternalDbUserRecord): Promise<void>;
}
