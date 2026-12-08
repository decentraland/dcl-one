import type { DeviceKind } from '../shared/safe-areas';
import type { UINode } from '../shared/tree-model';
import type { InteractionStateKey } from './interaction-convention';

export type Span = [number, number];

export interface InteractionStateStyles {
  uiTransform?: Record<string, unknown>;
  uiBackground?: Record<string, unknown>;
  uiText?: Record<string, unknown>;
  uiInput?: Record<string, unknown>;
  uiDropdown?: Record<string, unknown>;
}

export interface CodeInteraction {
  states: Partial<Record<InteractionStateKey, InteractionStateStyles>>;
  activeExpr?: string;
  name?: string;
}

export interface CodeUINode extends UINode {
  span: Span;
  uiName?: string;
  opaque?: { reason: string; raw: string };
  componentRef?: { name: string; props: ComponentRefProp[] };
  uiButton?: Record<string, unknown>;
  dynamicProps?: boolean;
  interaction?: CodeInteraction;
  platformVariant?: true;
  platform?: DeviceKind;
  children: CodeUINode[];
}

export interface ComponentRefProp {
  name: string;
  value?: string | number | boolean;
  expr?: string;
}

export interface ParsedUI {
  root: CodeUINode;
  spans: Map<number, Span>;
  astNodes: Map<number, unknown>;
  hasOpaque: boolean;
}
