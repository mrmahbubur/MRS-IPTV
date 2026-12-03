export interface EvaluateSessionExpirationOptions {
  maxAgeMs?: number;
  nowMs?: number;
  status?: string | null;
  expiredStatus?: string;
  terminalStatuses?: string[];
  activeStatuses?: string[] | null;
  requirePositiveTimestamp?: boolean;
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

export function parseTimestampMs(tsOrIso: unknown): number;
export function isTimestampExpired(tsOrIso: unknown, nowMs?: number): boolean;
export function getRemainingTimestampSeconds(tsOrIso: unknown, nowMs?: number): number;
export function evaluateSessionExpiration(
  createdAt: unknown,
  options?: EvaluateSessionExpirationOptions
): SessionExpirationEvaluation;
