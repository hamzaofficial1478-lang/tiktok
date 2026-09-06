import { isAutoRetryable, type ErrorCode } from '@shared/errors';

/**
 * One initial attempt and at most two automatic retries, including the
 * end-of-run sweep. A manual Retry starts a fresh budget.
 *
 * Which errors retry is not decided here — it is read from the taxonomy's
 * `autoRetry` flag, so there is exactly one place that knows a deleted video
 * must never consume a retry.
 */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];
export const MAX_RETRIES = RETRY_DELAYS_MS.length;

/** Proportion of the delay to jitter by, ± — spreads a batch's retries out. */
const JITTER_RATIO = 0.2;

export interface RetryDecision {
  readonly retry: boolean;
  /** Milliseconds to wait before the next attempt; 0 when not retrying. */
  readonly delayMs: number;
  readonly reason: string;
}

/**
 * @param attemptCount how many attempts have already failed, including the one
 *                     that just did (so the first failure passes 1).
 */
export function decideRetry(
  code: ErrorCode,
  attemptCount: number,
  random: () => number = Math.random,
): RetryDecision {
  if (!isAutoRetryable(code)) {
    return { retry: false, delayMs: 0, reason: `${code} is terminal; retrying would waste the rate budget` };
  }

  if (attemptCount >= MAX_RETRIES + 1) {
    return { retry: false, delayMs: 0, reason: `gave up after ${attemptCount} attempts` };
  }

  const base = RETRY_DELAYS_MS[Math.min(attemptCount - 1, RETRY_DELAYS_MS.length - 1)] as number;
  const offset = (random() * 2 - 1) * base * JITTER_RATIO;
  return {
    retry: true,
    delayMs: Math.max(0, Math.round(base + offset)),
    reason: `attempt ${attemptCount} of ${MAX_RETRIES + 1}`,
  };
}
