import React, { useState } from 'react';

import { t, tRich } from '../../../../lib/i18n';
import { Container } from '../../../Container';
import { analytics, Event } from '../../../../lib/logic/analytics';
import { isValidIdentifier } from '../../../../lib/sdk/operations/validators';
import { Dropdown, TextField } from '../../../ui';
import type { BindVariable } from '../../code/bindings';
import { addBindProp, removeProp, retypeProp, useCodeState } from '../../code/store';
import { TrashIcon } from '../../icons';

import './CodeVariablesPanel.css';

const TYPES = ['string', 'number', 'boolean', 'callback'];
const TYPE_OPTIONS = TYPES.map(t => ({ value: t, label: t }));

const CodePropsPanelComponent: React.FC = () => {
  const { filename, bindingSurface } = useCodeState();
  const [name, setName] = useState('');
  const [type, setType] = useState('string');

  if (!filename) return null;

  const propVars = bindingSurface.variables.filter(v => v.expr.startsWith('props.'));
  const taken = new Set(bindingSurface.variables.map(v => v.name));
  const trimmed = name.trim();
  const canAdd = isValidIdentifier(trimmed) && !taken.has(trimmed);

  const add = () => {
    if (!canAdd) return;
    void addBindProp(trimmed, type);
    analytics.track(Event.ADD_UI_LOGIC, { logicType: 'input' });
    setName('');
  };

  return (
    <Container
      label={t('Inputs')}
      initialOpen
    >
      <div className="ui-designer-code-variables ui-designer-code-props">
        <div className="ui-designer-code-variables-hint">
          {tRich(
            'Values this component receives when nested. Bind a field to <code>props.name</code>.',
            { code: text => <code>{text}</code> },
          )}
        </div>

        {propVars.length === 0 ? (
          <div className="ui-designer-code-variables-empty">{t('No inputs yet.')}</div>
        ) : null}

        {propVars.map((v: BindVariable) => (
          <div
            key={v.name}
            className="ui-designer-code-variable-row"
          >
            <span
              className="ui-designer-code-variable-name"
              title={v.name}
            >
              {v.name}
            </span>
            <Dropdown
              aria-label={t('Type of {name}', { name: v.name })}
              options={
                TYPES.includes(v.type)
                  ? TYPE_OPTIONS
                  : [...TYPE_OPTIONS, { value: v.type, label: v.type, disabled: true }]
              }
              value={v.type}
              onChange={e => void retypeProp(v.name, String(e.target.value))}
            />
            <button
              type="button"
              className="ui-designer-code-variable-delete ui-designer-icon-btn ui-designer-compact"
              title={t('Delete {name}', { name: v.name })}
              aria-label={t('Delete {name}', { name: v.name })}
              onClick={() => void removeProp(v.name)}
            >
              <TrashIcon />
            </button>
          </div>
        ))}

        <div className="ui-designer-code-variables-add">
          <TextField
            aria-label={t('New input name')}
            value={name}
            placeholder={t('Name')}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') add();
            }}
          />
          <Dropdown
            aria-label={t('New input type')}
            options={TYPE_OPTIONS}
            value={type}
            onChange={e => setType(String(e.target.value))}
          />
          <button
            type="button"
            className="ui-designer-code-add ui-designer-icon-btn"
            aria-label={t('Add input')}
            disabled={!canAdd}
            onClick={add}
          >
            +
          </button>
        </div>
      </div>
    </Container>
  );
};

export const CodePropsPanel = React.memo(CodePropsPanelComponent);
export default CodePropsPanel;
