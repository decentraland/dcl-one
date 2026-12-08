import type { AssetContainer } from '@babylonjs/core/assetContainer';

/**
 * Whether a loaded glTF is an emote: it needs both an animation clip and the avatar armature
 * (`Armature_Prop` covers emotes that carry a prop). Either alone admits scene models.
 */
export function isEmoteContainer(
  container: Pick<AssetContainer, 'animationGroups' | 'transformNodes'>,
): boolean {
  if (container.animationGroups.length === 0) return false;

  const armature = container.transformNodes.find(node => node.name === 'Armature');
  if (!armature) return false;

  return armature
    .getChildren()
    .some(child => child.name.startsWith('Avatar_') || child.name.startsWith('Armature_Prop'));
}
