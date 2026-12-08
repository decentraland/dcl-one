import type { ScriptParamUnion } from '../types';
import type { ParamUpdate } from './update';

export type Props = {
  name: string;
  param: ScriptParamUnion;
  siblings?: Record<string, unknown>;
  getError?: (param: ScriptParamUnion) => string | undefined;
  onUpdate: (update: ParamUpdate) => void;
};
