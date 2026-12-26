import { ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';
import { DatabaseUnavailableException } from './database-unavailable.exception';

/**
 * Adds a Retry-After header to the 503 sent while the database circuit is
 * open. Otherwise the response is Nest's usual one (statusCode, message,
 * error).
 */
@Catch(DatabaseUnavailableException)
export class DatabaseUnavailableFilter extends BaseExceptionFilter {
  catch(exception: DatabaseUnavailableException, host: ArgumentsHost) {
    if (host.getType() === 'http') {
      host
        .switchToHttp()
        .getResponse<Response>()
        .setHeader('Retry-After', String(exception.retryAfterSeconds));
    }
    super.catch(exception, host);
  }
}
