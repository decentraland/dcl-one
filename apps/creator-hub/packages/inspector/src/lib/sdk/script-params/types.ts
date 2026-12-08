import type { Entity } from '@dcl/ecs';
import type { ActionRef } from '@dcl/asset-packs';

export type ScriptLayout = {
  params: Record<string, ScriptParamUnion>;
  actions?: ScriptAction[];
  // Event names reactions can hook, from `@event` JSDoc tags.
  events?: string[];
  error?: string;
};

export type ScriptAction = {
  methodName: string;
  description?: string;
  params: Record<string, ScriptParamUnion>;
};

export type ScriptParamUnion =
  | ScriptParamNumber
  | ScriptParamSlider
  | ScriptParamBoolean
  | ScriptParamString
  | ScriptParamEnum
  | ScriptParamColor
  | ScriptParamEntity
  | ScriptParamAction
  | ScriptParamObject
  | ScriptParamArray;

export type ScriptParam = {
  optional?: boolean;
  tooltip?: string;
  // `@enabledIf <key>` (or `!<key>`): the field is locked unless the sibling `<key>` is on (or off with `!`).
  enabledIf?: string;
};

export type ScriptParamNumber = ScriptParam & {
  type: 'number';
  value: number;
};

export type ScriptParamSlider = ScriptParam & {
  type: 'slider';
  value: number;
  min: number;
  max: number;
  step: number;
};

export type ScriptParamBoolean = ScriptParam & {
  type: 'boolean';
  value: boolean;
};

export type ScriptParamString = ScriptParam & {
  type: 'string';
  value: string;
  // `@actionsOf <key>`: the value is an action of the entity held by sibling field `<key>`.
  actionsOf?: string;
  // `@format wallet`: an Ethereum address. `@format image|audio|video|model`: a scene file path.
  format?: ScriptStringFormat;
};

export type ScriptFileFormat = 'image' | 'audio' | 'video' | 'model';
export type ScriptStringFormat = 'wallet' | ScriptFileFormat;

// String-literal unions become a dropdown; `value` is the current choice.
export type ScriptParamEnum = ScriptParam & {
  type: 'enum';
  value: string;
  options: string[];
};

export type ScriptColor = { r: number; g: number; b: number; a?: number };

// Color3/Color4 params use the Material colour picker (RGB only; a Color4 keeps its declared alpha).
// `value` is the plain `{ r, g, b }` (plus `a` for Color4).
export type ScriptParamColor = ScriptParam & {
  type: 'color';
  value: ScriptColor;
};

export type ScriptParamEntity = ScriptParam & {
  type: 'entity';
  value: Entity;
  // `@components <name>`: only entities with one of these full ECS names can be picked.
  components?: string[];
};

export type ScriptParamAction = ScriptParam & {
  type: 'action';
  value: ActionRef;
};

// A nested object param from an inline type literal. `value` is the plain JSON object the constructor gets;
// `fields` is editor-only schema. The runtime spreads `value` verbatim (see `resolveScriptParams`).
export type ScriptParamObject = ScriptParam & {
  type: 'object';
  value: Record<string, unknown>;
  fields: Record<string, ScriptParamUnion>;
};

// A list param from `T[]` or `Array<T>`. `value` is the plain JSON array; `item` is editor-only metadata for one element.
export type ScriptParamArray = ScriptParam & {
  type: 'array';
  value: unknown[];
  item: ScriptParamUnion;
};
