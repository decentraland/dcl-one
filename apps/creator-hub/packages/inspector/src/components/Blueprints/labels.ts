import { getComponentName } from '../../hooks/sdk/useEntityComponent';
import type { Override } from '../../lib/sdk/blueprints';
import { NAME } from '../../lib/sdk/blueprints';
import { formatLabel } from '../EntityInspector/ScriptInspector/ScriptParamField/labels';

/** Steps that lead to a value but say nothing about it. */
const SILENT = new Set(['value', 'layout', 'params', '$case']);

/** `action:Open` is the entry "Open" of a list, `script:assets/door.ts` the script `door.ts`. */
function getStepLabel(step: string): string {
  const [, kind, rest] = /^(action|trigger|clip|ref|script):(.*)$/.exec(step) ?? [];
  switch (kind) {
    case undefined:
      return formatLabel(step);
    case 'script':
      return rest.split('/').pop() ?? rest;
    case 'trigger':
      return formatLabel(rest.split(':')[0]);
    case 'ref':
      return rest.slice(rest.indexOf(':') + 1);
    default:
      return rest;
  }
}

/** What an override changes, such as "Material › Albedo Color". */
export function getOverrideLabel({
  component,
  path,
}: Pick<Override, 'component' | 'path'>): string {
  if (component === NAME) return 'Name';
  const steps = path.filter(step => !SILENT.has(step)).map(getStepLabel);
  // A component whose format changed has a version in its name.
  const name = getComponentName(component).replace(/-v\d+$/, '');
  return [name, ...steps].join(' › ');
}
