import { useEffect } from 'react';

import type { Project } from '/shared/types/projects';

import { actions } from '/@/modules/store/publishStatus';
import { useDispatch } from '#store';

/**
 * Keeps the publish status of the listed scenes up to date in the store: checked in the
 * background when the list opens, and again when a scene is added or published.
 */
export function usePublishStatuses(projects: Project[]) {
  const dispatch = useDispatch();
  const targets = JSON.stringify(
    projects
      .map(({ path, title, scene, worldConfiguration, info }) => [
        path,
        title,
        scene.base,
        worldConfiguration?.name,
        info.deployments,
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );

  useEffect(() => {
    if (!projects.length) return;
    const check = dispatch(actions.fetchPublishStatuses(projects));
    return () => check.abort();
  }, [targets]);
}
