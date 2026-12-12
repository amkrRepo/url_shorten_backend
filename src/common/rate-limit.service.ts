import { Inject, Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

export type RateLimitedRoute = 'shorten' | 'redirect';
export type Tier = 'free' | 'enterprise';

export interface RateLimitOptions {
  refillMs: number;
  limits: Record<RateLimitedRoute, Record<Tier, number>>;
}

export const RATE_LIMIT_OPTIONS = Symbol('RATE_LIMIT_OPTIONS');

const envNumber = (name: string, fallback: number) =>
  Number(process.env[name]) || fallback;

export const rateLimitOptionsFromEnv = (): RateLimitOptions => ({
  refillMs: envNumber('RATE_LIMIT_REFILL_MS', 60_000),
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
  retryAt: number;
}

export const RATE_LIMIT_KEY_PREFIX = 'rl:tb:';

const TAKE_TOKEN_SCRIPT = `
local capacity = tonumber(ARGV[1])
local refill_ms = tonumber(ARGV[2])
local rate = capacity / refill_ms

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

local ms_until_full = math.ceil((capacity - tokens) / rate)
local ms_until_next = 0
if tokens < 1 then
  ms_until_next = math.ceil((1 - tokens) / rate)
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.max(1, ms_until_full))

return {allowed, math.floor(tokens), ms_until_next, ms_until_full}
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
   * Takes one token from the bucket for `key`, whose capacity is `limit` and
   * which refills fully every `refillMs`. A client can burst up to `limit`
   * requests at once, then gets one more every `refillMs / limit`.
   *
   * Returns null when Redis is unreachable: the caller should let the request
   * through (fail open) so a Redis outage doesn't take the whole API down.
   */
  async hit(key: string, limit: number): Promise<RateLimitResult | null> {
    let allowed: number;
    let remaining: number;
    let msUntilNext: number;
    let msUntilFull: number;
    try {
      [allowed, remaining, msUntilNext, msUntilFull] = (await this.redis.eval(
        TAKE_TOKEN_SCRIPT,
        1,
        `${RATE_LIMIT_KEY_PREFIX}${key}`,
        limit,
        this.options.refillMs,
      )) as [number, number, number, number];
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

    const now = Date.now();
    return {
      allowed: allowed === 1,
      limit,
      remaining,
      resetAt: now + msUntilFull,
      retryAt: now + msUntilNext,
    };
  }
}
