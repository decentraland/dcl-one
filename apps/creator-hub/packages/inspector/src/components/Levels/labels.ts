import { t } from '../../lib/i18n';
import { getComponentName } from '../../hooks/sdk/useEntityComponent';
import type { DocumentEvent, Override } from '../../lib/sdk/levels';
import type { NotificationType } from '../../hooks/useSnackbar';
import { CoreComponents } from '../../lib/sdk/components';
import { LevelFormatError, NAME } from '../../lib/sdk/levels';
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
  if (component === NAME) return t('Name');
  const steps = path.filter(step => !SILENT.has(step)).map(getStepLabel);
  if (component === CoreComponents.TRANSFORM && steps.length) return steps.join(' › ');
  // A component whose format changed has a version in its name.
  const name = getComponentName(component).replace(/-v\d+$/, '');
  return [name, ...steps].join(' › ');
}

/** "1 part", "4 parts". */
export const countParts = (count: number) =>
  t('{count, plural, one {# part} other {# parts}}', { count });

/** Why an edit failed. Only the errors of the file format, which other code uses too, are in English. */
export function getErrorText(error: unknown): string {
  if (error instanceof LevelFormatError) return t(error.message);
  return error instanceof Error ? error.message : t('The level was not changed');
}

type Notice = { severity: NotificationType; message: string; description?: string };

/** What the creator is told about an open level. */
export function describeEvent(event: DocumentEvent): Notice {
  const { name } = event;
  switch (event.kind) {
    case 'saved': {
      const { updated, kept } = event;
      const saved =
        updated && t('{count, plural, one {# copy} other {# copies}} updated', { count: updated });
      const changes =
        kept.length === 0
          ? ''
          : kept.length === 1
            ? t('{name} keeps its own changes', { name: kept[0] })
            : t('{count} of them keep their own changes', { count: kept.length });
      return {
        severity: 'success',
        message: t('{name} saved', { name }),
        description:
          updated === null
            ? t('Its copies stay as they were: they would get too many parts at once')
            : saved
              ? [saved, changes].filter(Boolean).join('. ')
              : undefined,
      };
    }
    case 'restored':
      return {
        severity: 'info',
        message: t('{name} has changes from last time that are not saved', { name }),
        description: event.isOutdated
          ? t('Its file changed since. Saving replaces what is in it.')
          : undefined,
      };
    case 'unreadable':
      return {
        severity: 'error',
        message: t('The changes to {name} that were not saved can’t be read', { name }),
        description: t('It is as it was when it was last saved.'),
      };
    case 'conflict':
      return {
        severity: 'warning',
        message: event.isGone
          ? t('The file of {name} was deleted by another program', { name })
          : t('The file of {name} was changed by another program', { name }),
        description: event.isGone
          ? t('Your open copy of it is still here. Saving writes the file again.')
          : t('Your changes are still here. Saving replaces what is in the file.'),
      };
  }
}
