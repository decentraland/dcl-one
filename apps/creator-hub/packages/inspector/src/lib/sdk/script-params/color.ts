import type { ScriptColor, ScriptParamColor } from './types';

export function isColorValue(value: unknown): value is ScriptColor {
  if (!value || typeof value !== 'object') return false;
  const { r, g, b } = value as Record<string, unknown>;
  return typeof r === 'number' && typeof g === 'number' && typeof b === 'number';
}

// Shapes a colour to the declared kind: Color3 drops `a`; Color4 always carries one, opaque by default.
export function toColorOfKind(value: ScriptColor, alpha: boolean): ScriptColor {
  const { r, g, b } = value;
  if (!alpha) return { r, g, b };
  return { r, g, b, a: typeof value.a === 'number' ? value.a : 1 };
}

// Keeps a stored colour, reshaped to the declared kind; a Color3 to Color4 change gains an opaque alpha.
export function reconcileColor(sourceParam: ScriptParamColor, storedValue: unknown): ScriptColor {
  return toColorOfKind(
    isColorValue(storedValue) ? storedValue : sourceParam.value,
    sourceParam.value.a !== undefined,
  );
}
