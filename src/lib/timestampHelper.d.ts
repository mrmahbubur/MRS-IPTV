export interface SessionExpirationOptions {
  nowMs?: number;
  maxAgeMs?: number;
  requirePositiveTimestamp?: boolean;
  expiredStatus?: string;
  status?: string | null;
  activeStatuses?: string[];
  terminalStatuses?: string[];
}

export interface SessionExpirationEvaluation {
  expired: boolean;
  isStale: boolean;
  isExpiredStatus: boolean;
  shouldInvalidate: boolean;
  createdMs: number;
  elapsedMs: number;
  expiresAtMs: number;
}

export interface SessionStatusValidationResult extends SessionExpirationEvaluation {
  status: string;
  isAlreadyUsed: boolean;
  isExpired: boolean;
  valid: boolean;
}

export interface PassExpirationOptions {
  nowMs?: number;
  expiryFields?: string[];
  ignoreActiveFalse?: boolean;
  requireExpiry?: boolean;
  treatMissingAsExpired?: boolean;
  requirePositiveExpiry?: boolean;
  treatInvalidAsExpired?: boolean;
}

export interface PassExpirationEvaluation {
  valid: boolean;
  expired: boolean;
  revoked: boolean;
  inactive: boolean;
  missingExpiry: boolean;
  invalidExpiry: boolean;
  status: string;
  expiresAtRaw: unknown;
  expiresAtMs: number;
  remainingSeconds: number;
  reason: 'malformed' | 'revoked' | 'expired' | 'missing_expiry' | 'invalid_expiry' | null;
}

export function parseTimestampMs(tsOrIso: unknown): number;
export function isTimestampExpired(tsOrIso: unknown, nowMs?: number): boolean;
export function getRemainingTimestampSeconds(tsOrIso: unknown, nowMs?: number): number;
export function evaluateSessionExpiration(
  createdAt: unknown,
  options?: SessionExpirationOptions
): SessionExpirationEvaluation;
export function validateSessionStatus(
  session: Record<string, unknown> | null | undefined,
  options?: SessionExpirationOptions
): SessionStatusValidationResult;
export function evaluatePassExpiration(
  record: Record<string, unknown> | null | undefined,
  options?: PassExpirationOptions
): PassExpirationEvaluation;
export function isDailyPassExpired(
  pass: Record<string, unknown> | null | undefined,
  nowMs?: number,
  options?: { requireExpiry?: boolean }
): boolean;
