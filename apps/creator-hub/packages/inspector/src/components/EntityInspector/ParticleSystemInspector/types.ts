import type { Entity } from '@dcl/ecs';
import { TextureFilterMode, TextureWrapMode } from '@dcl/ecs';

import { t } from '../../../lib/i18n';

export enum ShapeType {
  POINT = 'point',
  SPHERE = 'sphere',
  CONE = 'cone',
  BOX = 'box',
}

export const SHAPE_TYPE_OPTIONS = [
  { label: t('Point'), value: ShapeType.POINT },
  { label: t('Sphere'), value: ShapeType.SPHERE },
  { label: t('Cone'), value: ShapeType.CONE },
  { label: t('Box'), value: ShapeType.BOX },
];

export enum BlendMode {
  PSB_ALPHA = 0,
  PSB_ADD = 1,
  PSB_MULTIPLY = 2,
}

export const BLEND_MODE_OPTIONS = [
  { label: t('Alpha'), value: String(BlendMode.PSB_ALPHA) },
  { label: t('Additive'), value: String(BlendMode.PSB_ADD) },
  { label: t('Multiply'), value: String(BlendMode.PSB_MULTIPLY) },
];

export enum PlaybackState {
  PS_PLAYING = 0,
  PS_PAUSED = 1,
  PS_STOPPED = 2,
}

export const PLAYBACK_STATE_OPTIONS = [
  { label: t('Playing'), value: String(PlaybackState.PS_PLAYING) },
  { label: t('Paused'), value: String(PlaybackState.PS_PAUSED) },
  { label: t('Stopped'), value: String(PlaybackState.PS_STOPPED) },
];

export enum SimulationSpace {
  PSS_LOCAL = 0,
  PSS_WORLD = 1,
}

export const SIMULATION_SPACE_OPTIONS = [
  { label: t('Local'), value: String(SimulationSpace.PSS_LOCAL) },
  { label: t('World'), value: String(SimulationSpace.PSS_WORLD) },
];

export const WRAP_MODE_OPTIONS = [
  { label: t('Repeat'), value: String(TextureWrapMode.TWM_REPEAT) },
  { label: t('Clamp'), value: String(TextureWrapMode.TWM_CLAMP) },
  { label: t('Mirror'), value: String(TextureWrapMode.TWM_MIRROR) },
];

export const FILTER_MODE_OPTIONS = [
  { label: t('Point'), value: String(TextureFilterMode.TFM_POINT) },
  { label: t('Bilinear'), value: String(TextureFilterMode.TFM_BILINEAR) },
  { label: t('Trilinear'), value: String(TextureFilterMode.TFM_TRILINEAR) },
];

// Engine defaults for unset texture modes (used for display only; unset values stay unset).
export const DEFAULT_WRAP_MODE = String(TextureWrapMode.TWM_CLAMP);
export const DEFAULT_FILTER_MODE = String(TextureFilterMode.TFM_BILINEAR);

export type EulerInput = { x: string; y: string; z: string };

export type TextureInput = {
  src: string;
  // Empty string means "unset" (engine default); the value only gets written when the user sets it.
  wrapMode: string;
  filterMode: string;
  // Hidden pass-through (no UI control): the explorers' particle texture path ignores offset
  // and tiling, so the fields are only carried so code-authored values survive an edit.
  offset: { x: string; y: string };
  tiling: { x: string; y: string };
};

export type BurstInput = {
  time: string;
  count: string;
  cycles: string;
  interval: string;
  probability: string;
};

export type ParticleSystemInput = {
  active: boolean;
  rate: string;
  maxParticles: string;
  lifetime: string;
  gravity: string;
  additionalForce: { x: string; y: string; z: string };
  initialSize: { start: string; end: string };
  sizeOverTime: { start: string; end: string };
  initialRotation: EulerInput;
  rotationOverTime: EulerInput;
  faceTravelDirection: boolean;
  initialColor: { startColor: string; startAlpha: string; endColor: string; endAlpha: string };
  colorOverTime: { startColor: string; startAlpha: string; endColor: string; endAlpha: string };
  initialVelocitySpeed: { start: string; end: string };
  textureEnabled: boolean;
  texture: TextureInput;
  blendMode: string;
  billboard: boolean;
  spriteSheetEnabled: boolean;
  spriteSheet: { tilesX: string; tilesY: string; framesPerSecond: string };
  shapeType: ShapeType;
  sphere: { radius: string };
  cone: { angle: string; radius: string };
  box: { x: string; y: string; z: string };
  loop: boolean;
  prewarm: boolean;
  simulationSpace: string;
  limitVelocityEnabled: boolean;
  limitVelocity: { speed: string; dampen: string };
  playbackState: string;
  bursts: BurstInput[];
};

export type Props = { entities: Entity[]; initialOpen?: boolean };
