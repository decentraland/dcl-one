import { getScriptParams } from './parser';
import { reconcileColor } from './color';
import { isMalformedParam, isPlainObject } from './validation';
import type { ScriptLayout, ScriptParamUnion } from './types';

export function parseLayout(layout?: string): ScriptLayout | undefined {
  if (!layout) return undefined;
  try {
    return JSON.parse(layout);
  } catch (error) {
    console.warn('Failed to parse script layout:', error);
    return undefined;
  }
}

// Reconciles a stored value with a fresh parse: structure and defaults from `sourceParam`, data
// from `storedValue`. Containers keep stored keys that still exist; leaves are validated against the fresh enum or range.
function reconcileValue(sourceParam: ScriptParamUnion, storedValue: unknown): unknown {
  switch (sourceParam.type) {
    case 'object': {
      if (!isPlainObject(storedValue)) return sourceParam.value;
      const defaults = isPlainObject(sourceParam.value) ? sourceParam.value : {};
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, fieldParam] of Object.entries(sourceParam.fields)) {
        if (Object.hasOwn(storedValue, key)) {
          result[key] = reconcileValue(fieldParam, storedValue[key]);
        } else {
          result[key] = Object.hasOwn(defaults, key) ? defaults[key] : fieldParam.value;
        }
      }
      return result;
    }
    case 'array':
      if (!Array.isArray(storedValue)) return sourceParam.value;
      return storedValue.map(element => reconcileValue(sourceParam.item, element));
    case 'enum':
      return typeof storedValue === 'string' && sourceParam.options.includes(storedValue)
        ? storedValue
        : sourceParam.value;
    case 'slider': {
      const n = typeof storedValue === 'number' ? storedValue : sourceParam.value;
      return Math.min(Math.max(n, sourceParam.min), sourceParam.max);
    }
    case 'color':
      return reconcileColor(sourceParam, storedValue);
    default:
      return storedValue !== undefined ? storedValue : sourceParam.value;
  }
}

export function mergeLayout(source: ScriptLayout, target: ScriptLayout): ScriptLayout {
  const layout: ScriptLayout = { params: {}, actions: [] };

  for (const [name, value] of Object.entries(source.params)) {
    const targetParam = target.params[name];
    if (!targetParam || value.type !== targetParam.type) {
      layout.params[name] = value;
    } else if (value.type === 'object' && targetParam.type === 'object') {
      layout.params[name] = {
        ...value,
        value: reconcileValue(value, targetParam.value) as Record<string, unknown>,
      };
    } else if (value.type === 'array' && targetParam.type === 'array') {
      layout.params[name] = {
        ...value,
        value: reconcileValue(value, targetParam.value) as unknown[],
      };
    } else if (value.type === 'slider' && targetParam.type === 'slider') {
      const storedValue = typeof targetParam.value === 'number' ? targetParam.value : value.value;
      layout.params[name] = {
        ...value,
        value: Math.min(Math.max(storedValue, value.min), value.max),
      };
    } else if (value.type === 'enum' && targetParam.type === 'enum') {
      const storedValue =
        typeof targetParam.value === 'string' && value.options.includes(targetParam.value)
          ? targetParam.value
          : value.value;
      layout.params[name] = { ...value, value: storedValue };
    } else if (value.type === 'color' && targetParam.type === 'color') {
      layout.params[name] = { ...value, value: reconcileColor(value, targetParam.value) };
    } else {
      // Editor metadata (tooltip, @enabledIf, @components) comes from the fresh parse, so removing a tag takes effect.
      layout.params[name] = { ...value, value: targetParam.value } as ScriptParamUnion;
    }
  }

  layout.actions = source.actions;
  layout.events = source.events;
  layout.error = source.error;

  return layout;
}

/**
 * `stored` with each malformed object or list param rebuilt from `content`; others untouched.
 * Undefined when nothing was repaired or `content` does not parse.
 */
export function repairMalformedParams(
  stored: ScriptLayout,
  content: string,
): ScriptLayout | undefined {
  const source = getScriptParams(content);
  if (source.error) return undefined;

  const params = { ...stored.params };
  let repaired = false;
  for (const [name, param] of Object.entries(stored.params)) {
    const fresh = source.params[name];
    if (!isMalformedParam(param) || !fresh || fresh.type !== param.type) continue;
    params[name] = { ...fresh, value: reconcileValue(fresh, param.value) } as ScriptParamUnion;
    repaired = true;
  }
  return repaired ? { ...stored, params } : undefined;
}
