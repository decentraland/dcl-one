import { VscTrash as RemoveIcon } from 'react-icons/vsc';
import { cx } from '../../../../lib/utils/cx';

import type { ScriptParamArray, ScriptParamUnion } from '../types';
import { Container } from '../../../Container';
import { Button } from '../../../Button';
import { AddButton } from '../../AddButton';
import InfoTooltip from '../../../ui/InfoTooltip/InfoTooltip';
import { formatLabel } from './labels';
import { ScriptParamField } from './ScriptParamField';
import { resolveParamUpdate, type ParamUpdate } from './update';

import './ArrayField.css';

type Props = {
  name: string;
  param: ScriptParamArray;
  getError?: (param: ScriptParamUnion) => string | undefined;
  onUpdate: (update: ParamUpdate) => void;
};

const asArray = (prev: unknown): unknown[] => (Array.isArray(prev) ? prev : []);

// Renders a list param as add/remove rows, each reusing ScriptParamField with the array's item shape.
// Edits are functional updates (see update.ts), so row edits, adds and removes don't clobber one another.
export function ArrayField({ name, param, getError, onUpdate }: Props) {
  const { value, item } = param;
  const rows = asArray(value);
  const isLeaf = item.type !== 'object' && item.type !== 'array';

  return (
    <Container
      label={formatLabel(name)}
      initialOpen={false}
      variant="minimal"
      border
      rightContent={param.tooltip ? <InfoTooltip text={param.tooltip} /> : undefined}
    >
      {rows.map((element, index) => (
        <div
          className={cx('ArrayFieldRow', { leaf: isLeaf })}
          key={index}
        >
          <ScriptParamField
            name={`${index + 1}`}
            param={{ ...item, value: element } as ScriptParamUnion}
            getError={getError}
            onUpdate={childUpdate =>
              onUpdate((prev: unknown) => {
                const next = asArray(prev).slice();
                next[index] = resolveParamUpdate(childUpdate, next[index]);
                return next;
              })
            }
          />
          <Button
            variant="secondary"
            size="sm"
            className="ArrayFieldRemove"
            onClick={() => onUpdate((prev: unknown) => asArray(prev).filter((_, i) => i !== index))}
          >
            <RemoveIcon />
          </Button>
        </div>
      ))}
      <AddButton
        onClick={() => onUpdate((prev: unknown) => [...asArray(prev), structuredClone(item.value)])}
      >
        Add
      </AddButton>
    </Container>
  );
}
