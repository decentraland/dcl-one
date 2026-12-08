import { useEffect, useMemo, useState } from 'react';

import {
  fetchWorldSceneSizeLimit,
  getGenesisCitySceneSizeLimit,
} from '/@/modules/store/deployment/utils';

export type SceneSizeLimit = {
  limit: number | null;
  isLoading: boolean;
};

export function useSceneSizeLimit(target?: {
  isWorld: boolean;
  worldName?: string;
  parcels: string[];
  replacesWorld?: boolean;
  deploymentId?: string;
}): SceneSizeLimit {
  const isWorld = target?.isWorld;
  const worldName = target?.worldName;
  const replacesWorld = !!target?.replacesWorld;
  const parcelCount = target?.parcels.length;
  const parcelsKey = target?.parcels.join(';');
  const worldRequestKey =
    isWorld && worldName && parcelsKey !== undefined
      ? `${worldName}|${replacesWorld ? '*' : parcelsKey}|${target?.deploymentId ?? ''}`
      : null;

  const [worldLimit, setWorldLimit] = useState<{ requestKey: string; limit: number | null }>();

  useEffect(() => {
    if (worldRequestKey === null || !worldName || parcelsKey === undefined) return;

    let cancelled = false;
    const parcels = parcelsKey ? parcelsKey.split(';') : [];
    void fetchWorldSceneSizeLimit(worldName, parcels, { replacesWorld })
      .catch(() => null)
      .then(limit => {
        if (!cancelled) setWorldLimit({ requestKey: worldRequestKey, limit });
      });
    return () => {
      cancelled = true;
    };
  }, [worldRequestKey, worldName, parcelsKey, replacesWorld]);

  return useMemo(() => {
    if (isWorld === false && parcelCount !== undefined) {
      return { limit: getGenesisCitySceneSizeLimit(parcelCount), isLoading: false };
    }
    if (worldRequestKey === null) return { limit: null, isLoading: false };
    if (worldLimit?.requestKey !== worldRequestKey) return { limit: null, isLoading: true };
    return { limit: worldLimit.limit, isLoading: false };
  }, [isWorld, parcelCount, worldRequestKey, worldLimit]);
}
