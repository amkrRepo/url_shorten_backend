/**
 * Retries with exponential backoff and jitter, for errors that tend to clear
 * up on their own (a dropped connection, a deadlock, a briefly full pool).
 *
 * Retrying straight away makes an outage worse: every failed request hits the
 * struggling dependency again at once, so load goes up just as it can least
 * cope. Each wait here is double the last, up to a cap, and randomized so
 * clients that failed together don't all retry at the same moment.
 */

export type Jitter = 'full' | 'equal';

export interface BackoffOptions {
  /** Longest wait before the first retry. Doubles on each retry after that. */
  baseDelayMs: number;
  /** Cap on any single wait. */
  maxDelayMs: number;
  /**
   * - `full` (default): a random wait from 0 up to the backoff. Spreads
   *   retries out the most. Good for short in-request retries.
   * - `equal`: a random wait from half the backoff up to the backoff. Always
   *   waits at least half, so a background loop can't retry almost at once.
   */
  jitter?: Jitter;
}

export interface RetryOptions extends BackoffOptions {
  /** Total tries, including the first. 1 means don't retry. */
  maxAttempts: number;
  /** Only errors this returns true for are retried. Others throw at once. */
  isRetryable: (error: unknown) => boolean;
  /** Called before each wait, for logging. `retry` starts at 1. */
  onRetry?: (error: unknown, retry: number, delayMs: number) => void;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests. */
  random?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * How long to wait before retry number `retry` (1 = first retry), in ms:
 * min(maxDelayMs, baseDelayMs * 2^(retry - 1)), then jittered.
 */
export function backoffDelay(
  retry: number,
  { baseDelayMs, maxDelayMs, jitter = 'full' }: BackoffOptions,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (retry - 1));
  const delay =
    jitter === 'full'
      ? random() * ceiling
      : ceiling / 2 + random() * (ceiling / 2);
  return Math.round(delay);
}

/**
 * Runs `fn`, retrying it with backoff while it throws a retryable error.
 * When it gives up, the last error is rethrown as is, so callers handle
 * errors exactly as they would without retries.
 *
 * Only use this for operations that are safe to run twice. A write can fail
 * after the database committed it (say, the connection drops before the
 * reply arrives), and retrying it would then apply it twice.
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    isRetryable,
    onRetry,
    sleep = defaultSleep,
    random = Math.random,
  } = options;
  // A missing or invalid limit (NaN, 0) means a single try, never endless retries.
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts) || 1);

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryable(error)) {
        throw error;
      }
      const delayMs = backoffDelay(attempt, options, random);
      onRetry?.(error, attempt, delayMs);
      await sleep(delayMs);
    }
  }
}
