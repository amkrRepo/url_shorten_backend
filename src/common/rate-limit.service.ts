import { Inject, Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

export type RateLimitedRoute = 'shorten' | 'redirect';
export type Tier = 'free' | 'enterprise';

export interface RateLimitOptions {
  windowMs: number;
  /** Requests allowed per window, by route and tier. */
  limits: Record<RateLimitedRoute, Record<Tier, number>>;
}

export const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

const envNumber = (name: string, fallback: number) =>
  Number(process.env[name]) || fallback;

export const rateLimitOptionsFromEnv = (): RateLimitOptions => ({
  windowMs: envNumber('RATE_LIMIT_WINDOW_MS', 60_000),
  limits: {
    shorten: {
      free: envNumber('RATE_LIMIT_SHORTEN_FREE', 5),
      enterprise: envNumber('RATE_LIMIT_SHORTEN_ENTERPRISE', 10),
    },
    redirect: {
      free: envNumber('RATE_LIMIT_REDIRECT_FREE', 5),
      enterprise: envNumber('RATE_LIMIT_REDIRECT_ENTERPRISE', 50),
    },
  },
});

/** users.tier is a nullable string; anything that isn't enterprise is free. */
export const toTier = (tier: string | null | undefined): Tier =>
  tier === 'enterprise' ? 'enterprise' : 'free';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

export const RATE_LIMIT_KEY_PREFIX = 'rl:';

// INCR and PEXPIRE run as one atomic step. If they were two separate
// commands, a crash between them would leave a counter with no expiry and
// block that client forever. The PTTL < 0 branch repairs such a key anyway.
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);
  private redisDown = false;

  constructor(
    @Inject(RATE_LIMIT_OPTIONS) private readonly options: RateLimitOptions,
    private readonly redis: RedisService,
  ) {}

  limitFor(route: RateLimitedRoute, tier: Tier): number {
    return this.options.limits[route][tier];
  }

  /**
   * Counts one request for `key` in a fixed window stored in Redis.
   * Returns null when Redis is unreachable: the caller should let the request
   * through (fail open) so a Redis outage doesn't take the whole API down.
   */
  async hit(key: string, limit: number): Promise<RateLimitResult | null> {
    const { windowMs } = this.options;

    let count: number;
    let ttl: number;
    try {
      [count, ttl] = (await this.redis.eval(
        HIT_SCRIPT,
        1,
        `${RATE_LIMIT_KEY_PREFIX}${key}`,
        windowMs,
      )) as [number, number];
    } catch (error) {
      // Log only when Redis first fails, not on every request while it's down.
      if (!this.redisDown) {
        this.redisDown = true;
        this.logger.warn(
          `Rate limiting disabled, Redis unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return null;
    }

    if (this.redisDown) {
      this.redisDown = false;
      this.logger.log('Rate limiting restored, Redis is reachable again');
    }

    const resetAt = Date.now() + ttl;
    if (count > limit) {
      return { allowed: false, limit, remaining: 0, resetAt };
    }
    return { allowed: true, limit, remaining: limit - count, resetAt };
  }
}
