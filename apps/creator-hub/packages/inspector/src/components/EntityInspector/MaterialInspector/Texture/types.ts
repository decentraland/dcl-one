import { TextureFilterMode, TextureWrapMode } from '@dcl/ecs';

import { t } from '../../../../lib/i18n';
import type { useComponentInput } from '../../../../hooks/sdk/useComponentInput';
import type { AssetCatalogResponse } from '../../../../lib/data-layer/remote-data-layer';
import type { TextureType } from '../types';

export type Props = {
  label: string;
  texture: TextureType;
  files?: AssetCatalogResponse;
  getInputProps: ReturnType<typeof useComponentInput>['getInputProps'];
};

export enum Texture {
  TT_NONE = 'none',
  TT_TEXTURE = 'texture',
  TT_AVATAR_TEXTURE = 'avatarTexture',
  TT_VIDEO_TEXTURE = 'videoTexture',
  TT_UI_TEXTURE = 'uiTexture',
}

export type TextureInput = {
  type: Texture;
  src?: string;
  userId?: string;
  videoPlayerEntity?: string;
  uiCanvasEntity?: string;
  wrapMode: string;
  filterMode: string;
  offset?: {
    x: string;
    y: string;
  };
  tiling?: {
    x: string;
    y: string;
  };
};

export const WRAP_MODES = [
  {
    value: TextureWrapMode.TWM_REPEAT,
    label: t('Repeat'),
  },
  {
    value: TextureWrapMode.TWM_CLAMP,
    label: t('Clamp'),
  },
  {
    value: TextureWrapMode.TWM_MIRROR,
    label: t('Mirror'),
  },
];

export const FILTER_MODES = [
  {
    value: TextureFilterMode.TFM_POINT,
    label: t('Point'),
  },
  {
    value: TextureFilterMode.TFM_BILINEAR,
    label: t('Bilinear'),
  },
  {
    value: TextureFilterMode.TFM_TRILINEAR,
    label: t('Trilinear'),
  },
];

export const TEXTURE_TYPES = [
  { value: Texture.TT_NONE, label: t('None') },
  { value: Texture.TT_TEXTURE, label: t('Texture') },
  { value: Texture.TT_VIDEO_TEXTURE, label: t('VideoTexture') },
];

// A UI texture has no editor: the type is listed only for a material that already has one.
export const UI_TEXTURE_TYPE = { value: Texture.TT_UI_TEXTURE, label: t('UiTexture') };
