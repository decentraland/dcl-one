import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { Dropdown } from '../../components/ui';
import { trackDom } from './dom-tracker';
import type { RecordedEventInput, StopTracker } from './types';

const options = [
  { value: 'tween', label: 'Tween' },
  { value: 'sync', label: 'Multiplayer', disabled: true },
  { value: 'script', label: 'Open door', secondaryText: 'door.ts' },
];

describe('when a searchable Dropdown is used during a recording', () => {
  let emitted: RecordedEventInput[];
  let stop: StopTracker;

  beforeEach(() => {
    emitted = [];
    stop = trackDom({ doc: document, emit: event => emitted.push(event) });
  });

  afterEach(() => stop());

  const menuLines = () => emitted.filter(e => e.kind === 'menu').map(e => e.text);

  async function openFromKeyboard(props: Partial<React.ComponentProps<typeof Dropdown>>) {
    render(
      <Dropdown
        searchable
        options={options}
        onChange={vi.fn()}
        {...props}
      />,
    );
    // The observer that sees the menu open reports in a microtask.
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    });
  }

  it('should record its name and the labels of the options that can be picked', async () => {
    await openFromKeyboard({ 'aria-label': 'Add component' });
    expect(menuLines()).toEqual(['Opened menu "Add component": "Tween", "Open door"']);
  });

  it('should name it by its class when it has no label', async () => {
    await openFromKeyboard({ className: 'EntityDropdown' });
    expect(menuLines()).toEqual(['Opened menu "Entity Dropdown": "Tween", "Open door"']);
  });

  it('should record the picked option without its secondary text', async () => {
    await openFromKeyboard({ 'aria-label': 'Add component' });
    emitted = [];
    fireEvent.click(screen.getByText('Open door'));
    expect(menuLines()).toEqual(['Chose "Open door" in menu "Add component"']);
  });
});
