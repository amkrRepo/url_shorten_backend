import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Thrown instead of calling the database while its circuit breaker is open.
 * Responds with 503 and a Retry-After header (see DatabaseUnavailableFilter).
 */
export class DatabaseUnavailableException extends ServiceUnavailableException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      `Database is temporarily unavailable, retry in ${retryAfterSeconds}s`,
    );
  }
}
