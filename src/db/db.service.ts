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
import { describeDbError, isTransientDbError } from './db-errors';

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

@Injectable()
export class DbService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(DbService.name);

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
   * Runs a read, retrying with backoff on transient DB errors (dropped
   * connection, full pool, deadlock). Any other error, or the last
   * transient one, is thrown unchanged.
   *
   * Reads only. A write whose reply was lost may have been committed
   * already, and retrying it would apply it twice.
   *
   * `fn` must build a new query on each call, e.g.
   * `() => db.urls.findMany(...)`, so every attempt runs the query again.
   */
  retryRead<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    return retryWithBackoff(fn, {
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
    });
  }

  /**
   * With the pg adapter, $connect() doesn't open a connection, so it
   * succeeds even when Postgres is down. Ping with backoff instead, so the
   * app waits for a database that is still starting (e.g. both started by
   * podman-compose). If it's still unreachable, start anyway, as with
   * Redis: requests fail with 500 and /health reports the database "down"
   * until it's back.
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
