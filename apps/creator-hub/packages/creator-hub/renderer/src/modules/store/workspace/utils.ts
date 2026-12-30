import { DEPENDENCY_UPDATE_STRATEGY } from '/shared/types/settings';
import { PACKAGES } from '/shared/types/pkg';
import { type DependencyState } from '/shared/types/projects';

/** Installed `@dcl/sdk` versions that are updated on open or install, whatever the strategy. */
export const FORCE_UPDATE_SDK_VERSIONS: readonly string[] = ['7.35.0'];

export const LATEST_TAG = 'latest';

/** The dist-tag a forced update installs. */
export const FORCE_UPDATE_TAG = LATEST_TAG;

export const hasOutdatedDependencies = (deps: DependencyState) => {
  return !!Object.keys(deps).length;
};

/**
 * The SDK versions of an update, such as `SDK 7.34.0 → 7.35.1`. It reads `@dcl/sdk` alone, as
 * `@dcl/js-runtime` is released with the same version. Empty when the SDK is not updated or its new
 * version is only known as a dist-tag; an installed version that is not known is left out.
 */
export const describeSdkUpdate = (deps: DependencyState): string => {
  const { current, latest } = deps[PACKAGES.SDK_PACKAGE] ?? {};
  if (!latest || latest === LATEST_TAG) return '';
  return current && current !== latest ? `SDK ${current} → ${latest}` : `SDK ${latest}`;
};

export const shouldUpdateDependencies = (
  strategy: DEPENDENCY_UPDATE_STRATEGY,
  deps: DependencyState,
) => {
  return strategy === DEPENDENCY_UPDATE_STRATEGY.AUTO_UPDATE && hasOutdatedDependencies(deps);
};

export const shouldNotifyUpdates = (
  strategy: DEPENDENCY_UPDATE_STRATEGY,
  deps: DependencyState,
) => {
  return strategy === DEPENDENCY_UPDATE_STRATEGY.NOTIFY && hasOutdatedDependencies(deps);
};
