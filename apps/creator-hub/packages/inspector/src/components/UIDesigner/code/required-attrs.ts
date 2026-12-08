import type { UINodeType } from '../shared/tree-model';

const REQUIRED_ATTR_DEFAULTS: Partial<Record<UINodeType, Record<string, string>>> = {
  Label: { value: "''" },
  Button: { value: "''" },
  Input: { placeholder: "''" },
};

/**
 * Defaults a bound expression for a required react-ecs prop (`Label.value`, `Input.placeholder`).
 * Editor props are optional, so `props.name` alone would not type-check; `?? default` keeps it compiling.
 * @returns the expression, wrapped as `${expr} ?? ${default}` only for a required attribute.
 */
export function coalesceRequiredAttr(type: UINodeType, name: string, expr: string): string {
  const def = REQUIRED_ATTR_DEFAULTS[type]?.[name];
  return def === undefined ? expr : `${expr} ?? ${def}`;
}
