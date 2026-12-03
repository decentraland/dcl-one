import { DEPENDENCY_UPDATE_STRATEGY } from '/shared/types/settings';
import { type DependencyState } from '/shared/types/projects';

/** Installed `@dcl/sdk` versions, snapshot builds included, updated on open or install whatever the strategy. */
export const FORCE_UPDATE_SDK_RANGE = '>=7.34.0 <7.35.1';

/** The dist-tag a forced update installs. */
export const FORCE_UPDATE_TAG = 'latest';

/** The dist-tag a forced update installs over a build published from the auth-server branch. */
export const FORCE_UPDATE_AUTH_SERVER_TAG = 'auth-server';

export const hasOutdatedDependencies = (deps: DependencyState) => {
  return !!Object.keys(deps).length;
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
