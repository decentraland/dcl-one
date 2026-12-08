import type { Project } from '/shared/types/projects';

/**
 * The world a project publishes to. `scene.json`'s `worldConfiguration` can be stale, since an older
 * sdk-commands writes back the copy it loaded: the latest recorded publish decides (a world when the
 * scene last went to a world, none when it last went to LAND).
 */
export function getProjectWorldName(project: Pick<Project, 'worldConfiguration' | 'info'>) {
  if (project.worldConfiguration?.name) return project.worldConfiguration.name;
  const records = Object.values(project.info?.deployments ?? {});
  const latest = records.reduce<(typeof records)[number] | undefined>(
    (last, record) => (!last || record.publishedAt > last.publishedAt ? record : last),
    undefined,
  );
  return latest?.worldName || undefined;
}
