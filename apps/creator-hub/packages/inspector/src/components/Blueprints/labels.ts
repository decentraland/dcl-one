import { getComponentName } from '../../hooks/sdk/useEntityComponent';
import type { DocumentEvent, Override } from '../../lib/sdk/blueprints';
import type { NotificationType } from '../../hooks/useSnackbar';
import { CoreComponents } from '../../lib/sdk/components';
import { NAME } from '../../lib/sdk/blueprints';
import { formatLabel } from '../EntityInspector/ScriptInspector/ScriptParamField/labels';

/** Steps that lead to a value but say nothing about it. */
const SILENT = new Set(['value', 'layout', 'params', '$case', 'material', 'pbr', 'unlit']);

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

/** What an override changes, such as "Material › Albedo Color", or "Position" for a place. */
export function getOverrideLabel({
  component,
  path,
}: Pick<Override, 'component' | 'path'>): string {
  if (component === NAME) return 'Name';
  const steps = path.filter(step => !SILENT.has(step)).map(getStepLabel);
  if (component === CoreComponents.TRANSFORM && steps.length) return steps.join(' › ');
  // A component whose format changed has a version in its name.
  const name = getComponentName(component).replace(/-v\d+$/, '');
  return [name, ...steps].join(' › ');
}

/** "1 copy", "4 copies". */
export const countOf = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

export const countCopiesLabel = (count: number) => countOf(count, 'copy', 'copies');

type Notice = { severity: NotificationType; message: string; description?: string };

/** What the creator is told about an open blueprint. */
export function describeEvent(event: DocumentEvent): Notice {
  const { name } = event;
  switch (event.kind) {
    case 'saved': {
      const { updated, kept } = event;
      const changes =
        kept.length === 0
          ? ''
          : kept.length === 1
            ? `. ${kept[0]} keeps its own changes`
            : `. ${kept.length} of them keep their own changes`;
      return {
        severity: 'success',
        message: `${name} saved`,
        description:
          updated === null
            ? 'Its copies stay as they were: they would get too many parts at once'
            : updated
              ? `${countCopiesLabel(updated)} updated${changes}`
              : undefined,
      };
    }
    case 'restored':
      return {
        severity: 'info',
        message: `${name} has changes from last time that are not saved`,
        description: event.isOutdated
          ? 'Its file changed since. Saving replaces what is in it.'
          : undefined,
      };
    case 'unreadable':
      return {
        severity: 'error',
        message: `The changes to ${name} that were not saved can’t be read`,
        description: 'It is as it was when it was last saved.',
      };
    case 'conflict':
      return {
        severity: 'warning',
        message: event.isGone
          ? `The file of ${name} was deleted by another program`
          : `The file of ${name} was changed by another program`,
        description: event.isGone
          ? 'Your open copy of it is still here. Saving writes the file again.'
          : 'Your changes are still here. Saving replaces what is in the file.',
      };
  }
}
