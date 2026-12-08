import {
  YGPT_ABSOLUTE,
  YGPT_RELATIVE,
  YGU_POINT,
  YGU_UNDEFINED,
} from '../../../../lib/sdk/ui-transform-constants';

export const FLOW_DIRECTIONS = {
  row: 0,
  column: 1,
  'column-reverse': 2,
  'row-reverse': 3,
} as const;

export type FlowDirection = keyof typeof FLOW_DIRECTIONS;
export type FlowValue = 'free' | FlowDirection;

export const YGW_NO_WRAP = 0;
export const YGW_WRAP = 1;
export const YGW_WRAP_REVERSE = 2;

const DIRECTION_NAMES = Object.keys(FLOW_DIRECTIONS) as FlowDirection[];

export function flowValue(transform: Record<string, unknown> | null): FlowValue {
  const direction = (transform ?? {}).flexDirection as number | undefined;
  if (direction === undefined) return 'free';
  return DIRECTION_NAMES.find(name => FLOW_DIRECTIONS[name] === direction) ?? 'row';
}

export const isFreeFlow = (transform: Record<string, unknown> | null | undefined): boolean =>
  ((transform ?? {}).flexDirection as number | undefined) === undefined;

export function absolutePatch() {
  return {
    positionType: YGPT_ABSOLUTE,
    positionTop: 0,
    positionTopUnit: YGU_POINT,
    positionLeft: 0,
    positionLeftUnit: YGU_POINT,
    positionRight: 0,
    positionRightUnit: YGU_UNDEFINED,
    positionBottom: 0,
    positionBottomUnit: YGU_UNDEFINED,
    marginTop: 0,
    marginTopUnit: YGU_UNDEFINED,
    marginRight: 0,
    marginRightUnit: YGU_UNDEFINED,
    marginBottom: 0,
    marginBottomUnit: YGU_UNDEFINED,
    marginLeft: 0,
    marginLeftUnit: YGU_UNDEFINED,
  };
}

export function inFlowPatch() {
  return {
    positionType: YGPT_RELATIVE,
    positionTop: 0,
    positionTopUnit: YGU_UNDEFINED,
    positionRight: 0,
    positionRightUnit: YGU_UNDEFINED,
    positionBottom: 0,
    positionBottomUnit: YGU_UNDEFINED,
    positionLeft: 0,
    positionLeftUnit: YGU_UNDEFINED,
  };
}

export function flowPatch(next: FlowValue, current: FlowValue): Record<string, unknown> | null {
  if (next === current) return null;
  return { flexDirection: next === 'free' ? undefined : FLOW_DIRECTIONS[next] };
}

export function isWrapping(transform: Record<string, unknown> | null): boolean {
  return (((transform ?? {}).flexWrap as number | undefined) ?? YGW_NO_WRAP) !== YGW_NO_WRAP;
}

export function wrapPatch(on: boolean): Record<string, unknown> {
  return { flexWrap: on ? YGW_WRAP : YGW_NO_WRAP };
}

export function wrapIsRepresentable(transform: Record<string, unknown> | null): boolean {
  return (((transform ?? {}).flexWrap as number | undefined) ?? YGW_NO_WRAP) !== YGW_WRAP_REVERSE;
}
