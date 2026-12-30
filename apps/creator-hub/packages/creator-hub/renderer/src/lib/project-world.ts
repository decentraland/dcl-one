import type { Project, ProjectDeployment } from '/shared/types/projects';

/** The project's last recorded publish. */
export function getLatestDeployment({ info }: Pick<Project, 'info'>) {
  return Object.values(info?.deployments ?? {}).reduce<ProjectDeployment | undefined>(
    (last, record) => (!last || record.publishedAt > last.publishedAt ? record : last),
    undefined,
  );
}

/**
 * The world a project publishes to.
 *
 * scene.json's `worldConfiguration` names it, but the data layer bundled in an older
 * sdk-commands (the Bevy editor's) writes back the copy it loaded over the whole file, which
 * drops the world a publish just added. The latest recorded publish keeps it: a world when the
 * scene last went to a world, none when it last went to LAND.
 */
export function getProjectWorldName(project: Pick<Project, 'worldConfiguration' | 'info'>) {
  if (project.worldConfiguration?.name) return project.worldConfiguration.name;
  return getLatestDeployment(project)?.worldName || undefined;
}
