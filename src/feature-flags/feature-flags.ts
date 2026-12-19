// Plain definitions with no Nest/Redis imports, so scripts can use them too.

/** Every flag the app knows about. Add new flags here. */
export const FEATURE_FLAGS = {
  PAGINATED_URL_LIST: 'paginated_url_list',
} as const;

export type FeatureFlag = (typeof FEATURE_FLAGS)[keyof typeof FEATURE_FLAGS];

export const ALL_FEATURE_FLAGS: FeatureFlag[] = Object.values(FEATURE_FLAGS);

/** Redis key holding a flag's rollout percentage (0-100). */
export const featureFlagKey = (flag: FeatureFlag) => `feature:${flag}:rollout`;

/** 0-100 from a stored value. Missing or invalid values are 0 (off). */
export function parsePercent(value: string | null): number {
  if (value === null || value.trim() === '') {
    return 0;
  }
  const percent = Number(value);
  return Number.isNaN(percent) ? 0 : Math.min(100, Math.max(0, percent));
}
