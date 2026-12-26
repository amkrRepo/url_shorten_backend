import 'dotenv/config';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { PrismaClient } from '../../generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { retryWithBackoff } from '../common/retry';
import {
  CircuitBreaker,
  CircuitOpenError,
  CircuitState,
} from '../common/circuit-breaker';
import { describeDbError, isTransientDbError } from './db-errors';
import { DatabaseUnavailableException } from './database-unavailable.exception';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});

const envNumber = (name: string, fallback: number) =>
  Number(process.env[name]) || fallback;

/**
 * Retries for reads made while a request waits. Kept small: with the
 * defaults the extra wait is at most 50 + 100 = 150ms before the request
 * fails with a 500. A quick failure is better than a slow one.
 */
const READ_RETRY = {
  maxAttempts: envNumber('DB_RETRY_MAX_ATTEMPTS', 3),
  baseDelayMs: envNumber('DB_RETRY_BASE_DELAY_MS', 50),
  maxDelayMs: envNumber('DB_RETRY_MAX_DELAY_MS', 500),
};

/**
 * Startup wait for the database: about 0.25s, 0.5s, 1s, 2s, 4s between
 * pings, so at most ~8s with the default 6 attempts.
 */
const STARTUP_RETRY = {
  maxAttempts: envNumber('DB_STARTUP_MAX_ATTEMPTS', 6),
  baseDelayMs: 250,
  maxDelayMs: 4000,
  jitter: 'equal' as const,
};

/**
 * After DB_CIRCUIT_FAILURE_THRESHOLD calls in a row fail with a transient
 * error, stop calling the database for DB_CIRCUIT_COOLDOWN_MS. Each app
 * instance has its own breaker, in memory.
 */
const CIRCUIT = {
  failureThreshold: envNumber('DB_CIRCUIT_FAILURE_THRESHOLD', 3),
  cooldownMs: envNumber('DB_CIRCUIT_COOLDOWN_MS', 10_000),
};

@Injectable()
export class DbService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(DbService.name);

  private readonly circuit = new CircuitBreaker({
    ...CIRCUIT,
    isFailure: isTransientDbError,
    onStateChange: (from, to) => this.onCircuitStateChange(from, to),
  });

  constructor() {
    super({ adapter });
  }

  async onModuleInit() {
    await this.$connect();
    await this.waitForDatabase();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  /**
   * Runs a DB call through the circuit breaker. While the circuit is open
   * the call isn't made, and DatabaseUnavailableException (503 with
   * Retry-After) is thrown instead. Safe for writes too: a rejected call
   * never reaches the database, so nothing can be applied twice.
   *
   * Not used by /health, the startup ping or the visit flush: health has to
   * report the real state, and the other two have their own backoff.
   */
  async guard<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.circuit.execute(fn);
    } catch (error) {
      if (error instanceof CircuitOpenError) {
        Sentry.addBreadcrumb({
          category: 'db.circuit',
          level: 'warning',
          message: `${operation} rejected, circuit open`,
          data: { retryAfterMs: error.retryAfterMs },
        });
        throw new DatabaseUnavailableException(
          Math.max(1, Math.ceil(error.retryAfterMs / 1000)),
        );
      }
      throw error;
    }
  }

  /**
   * Runs a read, retrying with backoff on transient DB errors (dropped
   * connection, full pool, deadlock). Any other error, or the last
   * transient one, is thrown unchanged.
   *
   * The circuit breaker wraps the retries, so one read that still fails
   * after all its retries counts as one failure, not one per attempt.
   *
   * Reads only. A write whose reply was lost may have been committed
   * already, and retrying it would apply it twice. Use guard() for writes.
   *
   * `fn` must build a new query on each call, e.g.
   * `() => db.urls.findMany(...)`, so every attempt runs the query again.
   */
  retryRead<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    return this.guard(operation, () =>
      retryWithBackoff(fn, {
        ...READ_RETRY,
        isRetryable: isTransientDbError,
        onRetry: (error, retry, delayMs) => {
          this.logger.warn(
            `${operation}: transient DB error, retry ${retry} in ${delayMs}ms: ${describeDbError(error)}`,
          );
          Sentry.addBreadcrumb({
            category: 'db.retry',
            level: 'warning',
            message: `${operation} retry ${retry}`,
            data: { delayMs },
          });
        },
      }),
    );
  }

  private onCircuitStateChange(from: CircuitState, to: CircuitState): void {
    const cooldownSeconds = CIRCUIT.cooldownMs / 1000;
    if (to === 'open' && from === 'closed') {
      const message = `Database circuit opened after ${CIRCUIT.failureThreshold} failures in a row; DB calls get 503 for ${cooldownSeconds}s`;
      this.logger.error(message);
      // One Sentry event per outage, not one per rejected request.
      Sentry.captureMessage(message, 'warning');
    } else if (to === 'open') {
      this.logger.warn(
        `Database circuit trial call failed; open for another ${cooldownSeconds}s`,
      );
    } else if (to === 'half-open') {
      this.logger.log('Database circuit half-open; letting one call through');
    } else {
      this.logger.log('Database circuit closed; database is reachable again');
    }
  }

  /**
   * With the pg adapter, $connect() doesn't open a connection, so it
   * succeeds even when Postgres is down. Ping with backoff instead, so the
   * app waits for a database that is still starting (e.g. both started by
   * podman-compose). If it's still unreachable, start anyway, as with
   * Redis: requests that need the DB fail (500, then 503 once the circuit
   * breaker opens) and /health reports it "down" until it's back.
   */
  private async waitForDatabase(): Promise<void> {
    try {
      await retryWithBackoff(() => this.$queryRaw`SELECT 1`, {
        ...STARTUP_RETRY,
        isRetryable: isTransientDbError,
        onRetry: (error, retry, delayMs) => {
          this.logger.warn(
            `Database not reachable at startup (attempt ${retry}/${STARTUP_RETRY.maxAttempts}), retrying in ${delayMs}ms: ${describeDbError(error)}`,
          );
        },
      });
    } catch (error) {
      this.logger.error(
        'Could not reach the database at startup; requests that need it will fail until it is reachable',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
