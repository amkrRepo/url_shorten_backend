import { Injectable, Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import { createHash } from 'crypto';
import { RedisService } from '../redis/redis.service';
import { FeatureFlag, featureFlagKey, parsePercent } from './feature-flags';

/** How long a rollout value read from Redis is reused before re-reading. */
const ROLLOUT_CACHE_MS = 5000;

interface CachedRollout {
  percent: number;
  fetchedAt: number;
}

/**
 * Percentage rollouts (0-100) per flag, stored only in Redis so they can be
 * changed at runtime without a deploy:
 *   npm run flag -- paginated_url_list 10    # 10% of users
 *   npm run flag -- paginated_url_list 0     # kill switch
 *
 * Each subject (usually a user id) is put in a fixed bucket (0-99) by
 * hashing the flag name and the subject. The flag is on when
 * bucket < rollout, so:
 *   - a subject always gets the same answer (no flip-flopping),
 *   - going from 10% to 50% keeps the first 10% and adds 40% more,
 *   - each flag picks a different 10%, so the same users aren't the test
 *     group for every new feature.
 *
 * Rollouts are cached in memory for ROLLOUT_CACHE_MS, so a change takes up
 * to that long to reach every instance. If Redis can't be read, the last
 * value read is kept (a kill switch stays killed); if a value was never
 * read, the flag is off. A missing or invalid value is also off.
 */
@Injectable()
export class FeatureFlagsService {
  private readonly logger = new Logger(FeatureFlagsService.name);
  private readonly rollouts = new Map<FeatureFlag, CachedRollout>();

  constructor(private readonly redis: RedisService) {}

  /**
   * `subject` is what users are bucketed by. Use the user id on
   * authenticated routes. Routes without a user (e.g. redirect) need another
   * stable key, like `ip:${req.ip}` or `code:${short_code}`.
   */
  async isEnabled(
    flag: FeatureFlag,
    subject: string | number,
  ): Promise<boolean> {
    const rollout = await this.rolloutPercent(flag);
    const enabled = this.bucketFor(flag, subject) < rollout;

    // Tags every Sentry event in this request with the subject's cohort, so
    // errors and slow requests can be compared between "on" and "off".
    Sentry.setTag(`feature.${flag}`, enabled ? 'on' : 'off');

    return enabled;
  }

  /** Stable 0-99 bucket for this subject and flag. */
  bucketFor(flag: FeatureFlag, subject: string | number): number {
    const digest = createHash('sha256').update(`${flag}:${subject}`).digest();
    return digest.readUInt32BE(0) % 100;
  }

  private async rolloutPercent(flag: FeatureFlag): Promise<number> {
    const cached = this.rollouts.get(flag);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < ROLLOUT_CACHE_MS) {
      return cached.percent;
    }

    try {
      const percent = parsePercent(await this.redis.get(featureFlagKey(flag)));
      this.rollouts.set(flag, { percent, fetchedAt: now });
      return percent;
    } catch (error) {
      const fallback = cached?.percent ?? 0;
      this.logger.warn(
        `Could not read rollout for "${flag}" from Redis, using ${fallback}%: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      // Remember the failure too, so a Redis outage costs one attempt per
      // flag every ROLLOUT_CACHE_MS instead of one per request.
      this.rollouts.set(flag, { percent: fallback, fetchedAt: now });
      return fallback;
    }
  }
}
