// Show or change feature flag rollouts in Redis (the only place they live).
//
//   npm run flag                              # show every flag
//   npm run flag -- paginated_url_list        # show one flag
//   npm run flag -- paginated_url_list 10     # roll out to 10% of users
//   npm run flag -- paginated_url_list 0      # kill switch
//
// Uses REDIS_URL from .env (default redis://localhost:6379). Running
// instances pick up a change within a few seconds (ROLLOUT_CACHE_MS).
import 'dotenv/config';
import { Redis } from 'ioredis';
import {
  ALL_FEATURE_FLAGS,
  type FeatureFlag,
  featureFlagKey,
  parsePercent,
} from '../src/feature-flags/feature-flags';

const usage = `Usage: npm run flag -- [flag] [percent 0-100]
Flags: ${ALL_FEATURE_FLAGS.join(', ')}`;

async function main() {
  const [flagArg, percentArg] = process.argv.slice(2);

  if (flagArg && !ALL_FEATURE_FLAGS.includes(flagArg as FeatureFlag)) {
    throw new Error(`Unknown flag "${flagArg}".\n${usage}`);
  }

  const percent = percentArg === undefined ? undefined : Number(percentArg);
  if (
    percentArg !== undefined &&
    (percentArg.trim() === '' ||
      !Number.isFinite(percent) ||
      percent! < 0 ||
      percent! > 100)
  ) {
    throw new Error(`Percent must be 0-100, got "${percentArg}".`);
  }

  const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    // Fail fast instead of reconnecting forever when Redis isn't running.
    retryStrategy: () => null,
  });
  // The failed command below reports the error; don't also log it here.
  redis.on('error', () => {});

  try {
    await redis.ping();
  } catch {
    redis.disconnect();
    throw new Error(
      `Could not reach Redis at ${redisUrl}. Start it with \`podman-compose up -d redis\`.`,
    );
  }

  try {
    if (flagArg && percent !== undefined) {
      await redis.set(featureFlagKey(flagArg as FeatureFlag), String(percent));
    }

    const flags = flagArg ? [flagArg as FeatureFlag] : ALL_FEATURE_FLAGS;
    for (const flag of flags) {
      const raw = await redis.get(featureFlagKey(flag));
      const note = raw === null ? ' (not set, off)' : '';
      console.log(`${flag}: ${parsePercent(raw)}%${note}`);
    }
  } finally {
    redis.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
