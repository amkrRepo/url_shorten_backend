import 'dotenv/config';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Redis } from 'ioredis';

@Injectable()
export class RedisService
  extends Redis
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(RedisService.name);

  constructor() {
    super(process.env.REDIS_URL ?? 'redis://localhost:6379', {
      lazyConnect: true,

      // Commands fail fast instead of being retried: every caller has a
      // fallback (DB on a cache miss, rate limit fails open, flags keep their
      // last value), so a retry would only add latency to the redirect path.
      // Reconnecting already backs off: ioredis 6's default retryStrategy
      // waits min(50ms * 2^(n-1), 5s) plus up to 200ms of jitter.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 500,
    });

    this.on('error', (error: Error) => {
      this.logger.warn(`Redis error: ${error.message}`);
    });
  }

  async onModuleInit() {
    try {
      await this.connect();
    } catch (error) {
      this.logger.error(
        'Could not connect to Redis at startup; redirects will use the DB until it is reachable',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  async onModuleDestroy() {
    if (this.status === 'ready') {
      await this.quit();
    } else {
      this.disconnect();
    }
  }
}
