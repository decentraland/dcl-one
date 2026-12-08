import { Font } from '@dcl/ecs';

import { COLORS } from '../../../ui/ColorField/utils';

import { TEXT_ALIGN_MODES, FONTS } from '../../TextShapeInspector/utils';

import { SHAPES } from '../../MeshRendererInspector/utils';
import { MeshType } from '../../MeshRendererInspector/types';

import { COLLISION_LAYERS } from '../../GltfInspector/utils';

import { BUILT_IN_EMOTES } from '../../../../lib/logic/emotes';

import { LayerOptions } from '../../ActionInspector/TriggerProximityAction/types';

import { PLAY_MODE_OPTIONS as ANIMATION_PLAY_MODE_OPTIONS } from '../../ActionInspector/PlayAnimationAction/types';

import { PLAY_MODE_OPTIONS as SOUND_PLAY_MODE_OPTIONS } from '../../ActionInspector/PlaySoundAction/types';

import { MATERIAL_TYPES, TRANSPARENCY_MODES } from '../../MaterialInspector/utils';
import { TEXTURE_TYPES, WRAP_MODES, FILTER_MODES } from '../../MaterialInspector/Texture/types';

import { NETWORKS, NFT_STYLES } from '../../NftShapeInspector/utils';

import { INPUT_ACTIONS, POINTER_EVENTS_TYPES } from '../../PointerEventsInspector/utils';

export const DATA_SOURCES = {
  COLORS,
  TEXT_ALIGN_MODES,
  SHAPES,
  COLLISION_LAYERS,
  MeshType,
  FONTS,
  BUILT_IN_EMOTES,
  SOUND_PLAY_MODE_OPTIONS,
  ANIMATION_PLAY_MODE_OPTIONS,
  LayerOptions,
  MATERIAL_TYPES,
  TRANSPARENCY_MODES,
  TEXTURE_TYPES,
  WRAP_MODES,
  FILTER_MODES,
  NETWORKS,
  NFT_STYLES,
  INPUT_ACTIONS,
  POINTER_EVENTS_TYPES,
} as const;

// The value a component falls back to while the field is unset, for data sources whose dropdown
// would otherwise show nothing selected.
export function getDataSourceDefault(kind?: string): string | number | undefined {
  switch (kind) {
    case 'fonts':
      return Font.F_SANS_SERIF;
    default:
      return undefined;
  }
}

export function getDataSourceOptions(kind?: string): Array<{ value: any; label: string }> {
  switch (kind) {
    case 'colors':
      return COLORS;
    case 'textAlign':
      return TEXT_ALIGN_MODES;
    case 'shapes':
      return SHAPES;
    case 'collisionLayers':
      return COLLISION_LAYERS;
    case 'fonts':
      return FONTS;
    case 'emotes':
      return BUILT_IN_EMOTES;
    case 'soundPlayModes':
      return SOUND_PLAY_MODE_OPTIONS;
    case 'animationPlayModes':
      return ANIMATION_PLAY_MODE_OPTIONS;
    case 'proximityLayers':
      return LayerOptions;
    case 'materialTypes':
      return MATERIAL_TYPES;
    case 'transparencyModes':
      return TRANSPARENCY_MODES;
    case 'textureTypes':
      return TEXTURE_TYPES;
    case 'wrapModes':
      return WRAP_MODES;
    case 'filterModes':
      return FILTER_MODES;
    case 'networks':
      return NETWORKS;
    case 'nftStyles':
      return NFT_STYLES;
    case 'inputActions':
      return INPUT_ACTIONS;
    case 'pointerEventTypes':
      return POINTER_EVENTS_TYPES;
    default:
      return [];
  }
}
