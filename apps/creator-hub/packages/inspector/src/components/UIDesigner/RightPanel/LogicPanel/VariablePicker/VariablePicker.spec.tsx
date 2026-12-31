import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { addBindVariable } from '../../../code/store';
import { VariablePicker } from './VariablePicker';

vi.mock('../../../code/store', () => ({
  useCodeState: () => ({
    bindingSurface: {
      variables: [
        { name: 'label', type: 'string', expr: 'state.label' },
        { name: 'score', type: 'number', expr: 'state.score' },
        { name: 'flag', type: 'boolean', expr: 'state.flag' },
      ],
      actions: [{ name: 'onClick' }, { name: 'onHover' }],
    },
  }),
  addBindVariable: vi.fn(),
  addBindAction: vi.fn(),
}));

function renderPicker(kind: string, onPick = () => {}, onDismiss = () => {}) {
  const anchorRef = { current: document.createElement('button') };
  return render(
    <VariablePicker
      field={{ label: 'X', componentId: 'core::UiText', path: 'value', kind } as any}
      anchorRef={anchorRef as any}
      onPick={onPick}
      onDismiss={onDismiss}
    />,
  );
}

describe('VariablePicker type restriction (code mode)', () => {
  it('offers every variable for a string field, flagging coercions', () => {
    renderPicker('string');
    expect(screen.getByText('label')).toBeTruthy();
    expect(screen.getByText('score (number → string)')).toBeTruthy();
    expect(screen.getByText('flag (boolean → string)')).toBeTruthy();
  });

  it('offers only number variables for a number field', () => {
    renderPicker('number');
    expect(screen.getByText('score')).toBeTruthy();
    expect(screen.queryByText('label')).toBeNull();
    expect(screen.queryByText(/flag/)).toBeNull();
  });

  it('offers no variables for a color field (no compatible code type)', () => {
    renderPicker('color');
    expect(screen.getByText('No compatible variables.')).toBeTruthy();
  });

  it('closes without binding when the new variable is refused', async () => {
    vi.mocked(addBindVariable).mockResolvedValueOnce(false);
    const onPick = vi.fn();
    const onDismiss = vi.fn();
    renderPicker('number', onPick, onDismiss);

    fireEvent.click(screen.getByText('Add new variable'));
    fireEvent.click(screen.getByText('ADD'));

    await vi.waitFor(() => expect(onDismiss).toHaveBeenCalled());
    expect(onPick).not.toHaveBeenCalled();
  });
});
