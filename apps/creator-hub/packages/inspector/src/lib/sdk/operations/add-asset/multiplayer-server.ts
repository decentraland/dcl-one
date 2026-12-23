import type { IEngine } from '@dcl/ecs';
import type { AssetData } from '@dcl/asset-packs';

import type { EditorComponents } from '../../components';
import { EditorComponentNames } from '../../components';
import { ROOT } from '../../tree';

/** Whether the asset needs the multiplayer server and the scene has it off. */
export function lacksMultiplayerServer(
  engine: IEngine,
  asset: Pick<AssetData, 'needsMultiplayerServer'>,
): boolean {
  if (!asset.needsMultiplayerServer) return false;
  const Scene = engine.getComponent(EditorComponentNames.Scene) as EditorComponents['Scene'];
  return !Scene.getOrNull(ROOT)?.multiplayerServer;
}

export const getMultiplayerServerWarning = (name: string) =>
  `"${name}" needs the multiplayer server, which is off in this scene. To turn it on, set "authoritativeMultiplayer": true in scene.json.`;
