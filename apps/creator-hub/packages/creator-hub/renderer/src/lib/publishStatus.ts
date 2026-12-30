import type { ContentMapping } from '@dcl/schemas/dist/misc/content-mapping';

import { editor } from '#preload';
import { createLimit } from '/shared/limit';
import { isTimeAgo, minutes } from '/shared/time';
import type { Project, ProjectDeployment } from '/shared/types/projects';
import type { PublishStatus } from '/shared/types/publish-status';

import { config } from '/@/config';
import { type Coords, Lands } from '/@/lib/land';
import { getLatestDeployment, getProjectWorldName } from '/@/lib/project-world';
import { Worlds } from '/@/lib/worlds';

/** Where a scene was last published, and the record of it when this computer published it. */
type Target = { parcel: string; worldName?: string; record?: ProjectDeployment };

type LiveScene = {
  id: string;
  title?: string;
  base?: string;
  content: ContentMapping[];
  publishedAt: number;
  deployer?: string;
};

/** The scene live at a target, `null` for none, or `undefined` when it could not be read. */
type Lookup = LiveScene | null | undefined;

// A content server that just took a publish can answer with what was there before for a while.
const SETTLE_TIME = minutes(10);
const MAX_WORLD_REQUESTS = 6;

const toCoords = (parcel: string) => parcel.split(',').map(Number) as Coords;

function getTarget(project: Project): Target {
  const worldName = getProjectWorldName(project);
  const parcel = project.scene.base;
  const record =
    Object.values(project.info.deployments ?? {}).find(
      deployment => deployment.worldName === worldName && deployment.parcel === parcel,
    ) ?? getLatestDeployment(project);
  return record
    ? { parcel: record.parcel, worldName: record.worldName, record }
    : { parcel, worldName };
}

async function lookUpWorld(worldName: string, parcel: string): Promise<Lookup> {
  const [x, y] = toCoords(parcel);
  const result = await new Worlds().fetchWorldScenes(worldName, {
    limit: 1,
    offset: 0,
    x1: x,
    x2: x,
    y1: y,
    y2: y,
  });
  if (!result) return undefined;
  const [scene] = result.scenes;
  if (!scene) return null;
  return {
    id: scene.entityId,
    title: scene.entity.metadata?.display?.title,
    base: scene.entity.metadata?.scene?.base,
    content: scene.entity.content,
    publishedAt: new Date(scene.createdAt).getTime(),
    deployer: scene.deployer,
  };
}

async function lookUpLand(parcels: string[]): Promise<(parcel: string) => Lookup> {
  try {
    const scenes = await new Lands().fetchLandPublishedScenes(parcels.map(toCoords));
    return parcel => {
      const scene = scenes.find(({ pointers }) => pointers.includes(parcel));
      if (!scene) return null;
      return {
        id: scene.id,
        title: scene.metadata?.display?.title,
        base: scene.metadata?.scene?.base,
        content: scene.content,
        publishedAt: scene.timestamp,
      };
    };
  } catch (error) {
    console.warn('[PublishStatus] Could not read the scenes published on LAND', error);
    return () => undefined;
  }
}

/** With no record of a publish, only a scene of the same name and base parcel is this one. */
const isSameScene = (project: Project, live: LiveScene) =>
  live.base === project.scene.base && live.title === project.title;

async function getStatus(
  project: Project,
  { parcel, worldName, record }: Target,
  live: Lookup,
): Promise<PublishStatus | null> {
  const place = worldName ?? parcel;
  const recorded = record && { place, publishedAt: record.publishedAt };
  if (live === undefined) return recorded ? { kind: 'unverified', ...recorded } : null;

  const isRecorded = !!record && live?.id === record.deploymentHash;
  if (record && recorded && !isRecorded && (!live || live.publishedAt < record.publishedAt)) {
    if (isTimeAgo(record.publishedAt, SETTLE_TIME)) return { kind: 'published', ...recorded };
    // A scene older than the last publish can't have replaced it: the server is behind, or it is
    // the one of another environment, which records don't tell apart.
    if (live) return { kind: 'unverified', ...recorded };
  }
  if (!live || (!record && !isSameScene(project, live))) return null;

  const replacedRecorded = !!record && !isRecorded;
  const publishedAt = isRecorded ? record.publishedAt : live.publishedAt;
  const status = { place, publishedAt };
  let differs: boolean;
  try {
    differs = await editor.differsFromPublished(project.path, {
      content: live.content,
      contentsUrl: worldName
        ? `${config.get('WORLDS_CONTENT_SERVER_URL')}/contents`
        : `${config.get('PEER_URL')}/content/contents`,
      publishedAt,
      code: record?.code,
      replacedRecorded,
    });
  } catch (error) {
    console.warn(`[PublishStatus] Could not compare ${project.path} with what is live`, error);
    return { kind: 'unverified', ...status };
  }
  if (!differs) return { kind: 'published', ...status };
  if (isRecorded) return { kind: 'changed', ...status };
  if (!record) return { kind: 'different', ...status };
  const deployer =
    live.deployer ??
    (worldName ? undefined : (await new Lands().fetchDeployers([live.id]))[live.id]);
  return { kind: 'replaced', ...status, title: live.title, deployer };
}

/**
 * Compares each scene with what is live where it was last published, and reports it as soon as
 * it is known. A scene that is not live reports `null`.
 */
export async function checkPublishStatuses(
  projects: Project[],
  onStatus: (path: string, status: PublishStatus | null) => void,
): Promise<void> {
  const targets = projects.map(project => ({ project, target: getTarget(project) }));
  const landParcels = targets
    .filter(({ target }) => !target.worldName)
    .map(({ target }) => target.parcel);
  const land = landParcels.length ? lookUpLand([...new Set(landParcels)]) : undefined;
  const limit = createLimit(MAX_WORLD_REQUESTS);

  await Promise.all(
    targets.map(async ({ project, target }) => {
      const { worldName, parcel } = target;
      const live = worldName
        ? await limit(() => lookUpWorld(worldName, parcel))
        : (await land)?.(parcel);
      onStatus(project.path, await getStatus(project, target, live));
    }),
  );
}
