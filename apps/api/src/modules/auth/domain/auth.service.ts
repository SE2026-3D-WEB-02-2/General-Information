import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type AuthSessionResponseDto,
  type LoginRequestDto,
  type RegisterRequestDto,
  type UserSummary,
} from '@spriter/shared';
import {
  DUMMY_SCRYPT_HASH,
  MAX_PASSWORD_LENGTH,
  hashPasswordScrypt,
  hashPasswordScryptSync,
  verifyPasswordScrypt,
} from './password.ts';
import { type InternalDbUserRecord, type UserRepositoryPort } from './ports.ts';

export { MAX_PASSWORD_LENGTH, hashPasswordScrypt, hashPasswordScryptSync, verifyPasswordScrypt };

export const ACCESS_TOKEN_TTL_SECONDS = 86_400; // 24 hours
const MAX_NAME_OR_EMAIL_LENGTH = 255; // users.email / users.name are VARCHAR(255)
const MAX_AVATAR_URL_LENGTH = 2048;
const DEFAULT_DEV_JWT_SECRET = 'spriter-dev-hmac-secret-2026';

export type RegisterOutcome =
  | { status: 'OK'; session: AuthSessionResponseDto }
  | { status: 'EMAIL_EXISTS'; message: string }
  | { status: 'INVALID_INPUT'; message: string };

export type LoginOutcome =
  | { status: 'OK'; session: AuthSessionResponseDto }
  | { status: 'UNAUTHORIZED'; message: string };

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Pure duck-typed check for duplicate-email uniqueness errors from persistence adapters
 * (e.g. `DuplicateUserEmailError` with `code: 'EMAIL_ALREADY_EXISTS'` / `pgCode: '23505'`,
 * or raw PostgreSQL `23505` unique_violation on an email constraint) without importing
 * adapter modules (`R3: domain-is-pure`).
 */
function isDuplicateEmailPersistenceError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const candidate = err as { code?: unknown; pgCode?: unknown; constraint?: unknown };
  if (candidate.code === 'EMAIL_ALREADY_EXISTS' || candidate.pgCode === '23505') {
    return true;
  }
  if (candidate.code === '23505') {
    const constraint =
      typeof candidate.constraint === 'string' ? candidate.constraint.toLowerCase() : '';
    return constraint.length === 0 || constraint.includes('email');
  }
  return false;
}

export class AuthService {
  private readonly userRepo: UserRepositoryPort;
  private readonly jwtSecret: string;
  private readonly nowFn: () => Date;

  constructor(
    userRepo: UserRepositoryPort,
    jwtSecret?: string,
    nowFn: () => Date = () => new Date(),
  ) {
    const resolvedSecret = jwtSecret ?? process.env.JWT_SECRET;
    if (!resolvedSecret || resolvedSecret.trim().length === 0) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error(
          'FATAL: JWT_SECRET environment variable must be configured when NODE_ENV=production.',
        );
      }
      this.jwtSecret = DEFAULT_DEV_JWT_SECRET;
    } else {
      this.jwtSecret = resolvedSecret;
    }
    this.userRepo = userRepo;
    this.nowFn = nowFn;
  }

  private toUserSummary(record: InternalDbUserRecord): UserSummary {
    // Information Hiding: strips `password_hash` and `created_at`
    return {
      id: record.id,
      email: record.email,
      name: record.name,
      ...(record.avatar_url ? { avatarUrl: record.avatar_url } : {}),
      role: record.role,
    };
  }

  public signAccessToken(user: UserSummary): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const issuedAtSec = Math.floor(this.nowFn().getTime() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        sub: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        iat: issuedAtSec,
        exp: issuedAtSec + ACCESS_TOKEN_TTL_SECONDS,
      }),
    ).toString('base64url');

    const signature = createHmac('sha256', this.jwtSecret)
      .update(`${header}.${payload}`)
      .digest('base64url');

    return `${header}.${payload}.${signature}`;
  }

  public verifyAccessToken(token: string): UserSummary | null {
    if (typeof token !== 'string') {
      return null;
    }
    const segments = token.split('.');
    if (segments.length !== 3) {
      return null;
    }
    const [headerB64, payloadB64, signatureB64] = segments as [string, string, string];
    if (!headerB64 || !payloadB64 || !signatureB64) {
      return null;
    }

    const expectedSig = createHmac('sha256', this.jwtSecret)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');

    const sigBuf = Buffer.from(signatureB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    try {
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (!header || typeof header !== 'object' || Array.isArray(header)) {
        return null;
      }
      if (header.alg !== 'HS256') {
        return null;
      }
      if (header.typ !== undefined && header.typ !== 'JWT') {
        return null;
      }

      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null;
      }

      if (
        typeof payload.sub !== 'string' ||
        payload.sub.length === 0 ||
        typeof payload.email !== 'string' ||
        payload.email.length === 0 ||
        typeof payload.name !== 'string' ||
        (payload.role !== 'REVIEWER' && payload.role !== 'PROJECT_LEAD') ||
        typeof payload.exp !== 'number' ||
        !Number.isFinite(payload.exp)
      ) {
        return null;
      }

      const nowSec = Math.floor(this.nowFn().getTime() / 1000);
      if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > nowSec)) {
        return null;
      }
      if (payload.exp <= nowSec) {
        return null;
      }

      return {
        id: payload.sub,
        email: payload.email,
        name: payload.name,
        role: payload.role,
      };
    } catch {
      return null;
    }
  }

  public async register(dto: RegisterRequestDto): Promise<RegisterOutcome> {
    const email = typeof dto?.email === 'string' ? dto.email.trim().toLowerCase() : '';
    const name = typeof dto?.name === 'string' ? dto.name.trim() : '';
    const password = typeof dto?.password === 'string' ? dto.password : '';

    if (!email || !email.includes('@')) {
      return { status: 'INVALID_INPUT', message: 'A valid email address is required.' };
    }
    if (email.length > MAX_NAME_OR_EMAIL_LENGTH) {
      return {
        status: 'INVALID_INPUT',
        message: `Email must not exceed ${MAX_NAME_OR_EMAIL_LENGTH} characters.`,
      };
    }
    if (!name || name.length < 2) {
      return { status: 'INVALID_INPUT', message: 'Display name must be at least 2 characters.' };
    }
    if (name.length > MAX_NAME_OR_EMAIL_LENGTH) {
      return {
        status: 'INVALID_INPUT',
        message: `Display name must not exceed ${MAX_NAME_OR_EMAIL_LENGTH} characters.`,
      };
    }
    const avatarUrl: unknown = dto.avatarUrl;
    if (
      avatarUrl !== undefined &&
      (typeof avatarUrl !== 'string' ||
        avatarUrl.length > MAX_AVATAR_URL_LENGTH ||
        !isHttpUrl(avatarUrl))
    ) {
      return {
        status: 'INVALID_INPUT',
        message: `avatarUrl must be an http(s) URL of at most ${MAX_AVATAR_URL_LENGTH} characters.`,
      };
    }
    if (password.length < 8) {
      return { status: 'INVALID_INPUT', message: 'Password must be at least 8 characters long.' };
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      return {
        status: 'INVALID_INPUT',
        message: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.`,
      };
    }

    const existing = await this.userRepo.findByEmail(email);
    if (existing) {
      return { status: 'EMAIL_EXISTS', message: `Email "${email}" is already registered.` };
    }

    const nowIso = this.nowFn().toISOString();
    const record: InternalDbUserRecord = {
      id: randomUUID(),
      email,
      name,
      avatar_url: avatarUrl,
      // Security (#33): self-registration must never trust a client-supplied role.
      role: 'REVIEWER',
      password_hash: await hashPasswordScrypt(password),
      created_at: nowIso,
    };

    try {
      await this.userRepo.insert(record);
    } catch (err) {
      if (isDuplicateEmailPersistenceError(err)) {
        return { status: 'EMAIL_EXISTS', message: `Email "${email}" is already registered.` };
      }
      throw err;
    }
    const user = this.toUserSummary(record);
    return {
      status: 'OK',
      session: {
        user,
        accessToken: this.signAccessToken(user),
        expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
      },
    };
  }

  public async login(dto: LoginRequestDto): Promise<LoginOutcome> {
    const email = typeof dto?.email === 'string' ? dto.email.trim().toLowerCase() : '';
    const password = typeof dto?.password === 'string' ? dto.password : '';
    if (!email || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      return { status: 'UNAUTHORIZED', message: 'Invalid email or password.' };
    }

    const record = await this.userRepo.findByEmail(email);
    if (!record) {
      // Constant-work dummy scrypt verification mitigates email enumeration timing oracles.
      await verifyPasswordScrypt(password, DUMMY_SCRYPT_HASH);
      return { status: 'UNAUTHORIZED', message: 'Invalid email or password.' };
    }

    const validPassword = await verifyPasswordScrypt(password, record.password_hash);
    if (!validPassword) {
      return { status: 'UNAUTHORIZED', message: 'Invalid email or password.' };
    }

    const user = this.toUserSummary(record);
    return {
      status: 'OK',
      session: {
        user,
        accessToken: this.signAccessToken(user),
        expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS,
      },
    };
  }

  public async getAuthenticatedUser(accessToken: string): Promise<UserSummary | null> {
    const claims = this.verifyAccessToken(accessToken);
    if (!claims) {
      return null;
    }
    const dbUser = await this.userRepo.findById(claims.id);
    if (!dbUser) {
      return null;
    }
    return this.toUserSummary(dbUser);
  }
}
