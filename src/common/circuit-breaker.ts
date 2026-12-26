/**
 * A circuit breaker stops calling a dependency that keeps failing, instead of
 * piling more requests onto it.
 *
 *   CLOSED ──N failures in a row──▶ OPEN ──cooldown passes──▶ HALF-OPEN
 *     ▲                               ▲                           │
 *     └────── trial call succeeds ────┼───────────────────────────┤
 *                                     └──── trial call fails ─────┘
 *
 * - closed: calls go through. A failure adds one to a counter, a success
 *   resets it. When the counter reaches `failureThreshold`, the circuit opens.
 * - open: calls are rejected at once with CircuitOpenError, without calling
 *   the dependency, until `cooldownMs` has passed.
 * - half-open: one trial call goes through and the others are rejected. If
 *   the trial succeeds the circuit closes, and if it fails it opens again
 *   for another cooldown.
 *
 * Only errors `isFailure` returns true for count as failures. Any other
 * error means the dependency did answer (e.g. with a duplicate key error),
 * so it counts as a success.
 */

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Failures in a row that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before a trial call is allowed. */
  cooldownMs: number;
  /** Which errors mean the dependency is unhealthy. */
  isFailure: (error: unknown) => boolean;
  onStateChange?: (from: CircuitState, to: CircuitState) => void;
  /** Injectable clock. */
  now?: () => number;
}

/**
 * Suggested wait for callers rejected while a trial call is running. The
 * trial usually settles within milliseconds, so don't tell them to wait a
 * whole cooldown.
 */
const TRIAL_IN_PROGRESS_RETRY_MS = 1000;

export class CircuitOpenError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Circuit is open; retry in ${retryAfterMs}ms`);
    this.name = 'CircuitOpenError';
  }
}

export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  /** Id of the running trial call, or null if none is running. */
  private activeTrial: number | null = null;
  private trialStartedAt = 0;
  private nextTrialId = 1;

  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    // An invalid setting (NaN, 0, negative) falls back to the strictest safe
    // value rather than disabling the breaker or never closing it.
    this.failureThreshold = Math.max(
      1,
      Math.floor(options.failureThreshold) || 1,
    );
    this.cooldownMs = Math.max(0, options.cooldownMs || 0);
    this.now = options.now ?? Date.now;
  }

  get currentState(): CircuitState {
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const trialId = this.beforeCall();
    try {
      const result = await fn();
      this.onSuccess(trialId);
      return result;
    } catch (error) {
      if (this.options.isFailure(error)) {
        this.onFailure(trialId);
      } else {
        this.onSuccess(trialId);
      }
      throw error;
    }
  }

  /**
   * Throws CircuitOpenError if the call isn't allowed. Returns the trial id
   * if this call is the half-open trial, or null for a normal call.
   */
  private beforeCall(): number | null {
    if (this.state === 'closed') {
      return null;
    }

    const now = this.now();

    if (this.state === 'open') {
      const remaining = this.openedAt + this.cooldownMs - now;
      if (remaining > 0) {
        throw new CircuitOpenError(remaining);
      }
      this.transition('half-open');
    }

    // Half-open: one trial at a time. A trial still running after a whole
    // cooldown is taken to be stuck, and another one is allowed.
    if (
      this.activeTrial !== null &&
      now - this.trialStartedAt < this.cooldownMs
    ) {
      throw new CircuitOpenError(TRIAL_IN_PROGRESS_RETRY_MS);
    }

    this.activeTrial = this.nextTrialId++;
    this.trialStartedAt = now;
    return this.activeTrial;
  }

  private onSuccess(trialId: number | null): void {
    if (trialId !== null) {
      // A stuck trial that was replaced decides nothing when it finishes.
      if (trialId === this.activeTrial) {
        this.activeTrial = null;
        this.consecutiveFailures = 0;
        this.transition('closed');
      }
      return;
    }

    if (this.state === 'closed') {
      this.consecutiveFailures = 0;
    }
    // A call that started before the circuit opened and finished after
    // doesn't change anything. Only the trial decides when to close.
  }

  private onFailure(trialId: number | null): void {
    if (trialId !== null) {
      if (trialId === this.activeTrial) {
        this.activeTrial = null;
        this.open();
      }
      return;
    }

    if (this.state === 'closed') {
      this.consecutiveFailures++;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.open();
      }
    }
  }

  private open(): void {
    this.openedAt = this.now();
    this.transition('open');
  }

  private transition(to: CircuitState): void {
    const from = this.state;
    this.state = to;
    if (from !== to) {
      this.options.onStateChange?.(from, to);
    }
  }
}
