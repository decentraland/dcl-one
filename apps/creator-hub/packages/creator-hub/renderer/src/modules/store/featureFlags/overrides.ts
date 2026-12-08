import { type AiSharingDevEnv, buildEnv, devAiSharingUrl } from '/@/lib/aiSharingDevUrl';

import { FeatureFlag } from './types';

/**
 * Locally forced feature flags, merged over the service's in development. A flag the service does
 * not know is off everywhere, so this is how to open one still being built:
 *
 *   localStorage.setItem('creator-hub:feature-flags', '{"creatorhub-analytics":true}')
 *
 * A dev build with `VITE_AI_SHARING_API_URL` also turns `creatorhub-ai-prompt-sharing` on; stored
 * overrides still win. Never applied in a packaged build.
 */
export const FLAG_OVERRIDES_KEY = 'creator-hub:feature-flags';

export function applyFlagOverrides(
  serviceFlags: Record<string, boolean>,
  storage: Pick<Storage, 'getItem'> = localStorage,
  env: AiSharingDevEnv = buildEnv(),
): Record<string, boolean> {
  if (!env.DEV) return serviceFlags;

  const aiSharingDev = devAiSharingUrl(env) !== '';
  if (aiSharingDev) {
    console.info('[featureFlags] VITE_AI_SHARING_API_URL is set: AI prompt sharing is on');
  }
  const flags = aiSharingDev
    ? { ...serviceFlags, [FeatureFlag.AI_PROMPT_SHARING]: true }
    : serviceFlags;

  let raw: string | null = null;
  try {
    raw = storage.getItem(FLAG_OVERRIDES_KEY);
  } catch {
    return flags; // storage unavailable
  }
  if (!raw) return flags;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`[featureFlags] ${FLAG_OVERRIDES_KEY} is not valid JSON; ignoring it`);
    return flags;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.warn(`[featureFlags] ${FLAG_OVERRIDES_KEY} must be an object of flag booleans`);
    return flags;
  }

  // Only booleans, so a typo cannot switch a flag on with a truthy string.
  const overrides = Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>).filter(
      ([, value]) => typeof value === 'boolean',
    ),
  ) as Record<string, boolean>;

  if (Object.keys(overrides).length) {
    console.info('[featureFlags] applying local overrides:', overrides);
  }
  return { ...flags, ...overrides };
}
