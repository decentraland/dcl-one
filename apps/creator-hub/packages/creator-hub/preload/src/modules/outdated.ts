import semver from 'semver';

import type { Outdated } from '/shared/types/npm';

type OutdatedInfo = Outdated[string];

/**
 * Whether an `npm outdated` entry should surface an update prompt. `npm outdated` compares against `latest`, so it
 * also flags commit and experimental builds, where "updating" would pull the scene off its pinned line. Only a clean
 * official release that is behind `latest` prompts; a prerelease or build suffix, or a non-semver specifier, never does.
 *
 * @param info - The `{ current, latest }` entry reported by `npm outdated`.
 * @returns The outdated info when an update should be offered, or `null` to suppress it.
 */
export function resolveOutdated(info: OutdatedInfo): OutdatedInfo | null {
  const { current, latest } = info;

  const parsed = semver.parse(current, { loose: true });
  if (!parsed || parsed.prerelease.length > 0 || parsed.build.length > 0) {
    return null;
  }

  // A clean release can still be at or ahead of `latest`; prompting there would offer a no-op or a downgrade.
  if (!semver.valid(latest, { loose: true }) || !semver.lt(current, latest, { loose: true })) {
    return null;
  }

  return info;
}
