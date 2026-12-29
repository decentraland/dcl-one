import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { SearchField } from '.';

describe('when the SearchField is empty', () => {
  it('should be named by its placeholder and show no clear button', () => {
    render(
      <SearchField
        value=""
        onChange={vi.fn()}
        placeholder="Search components"
      />,
    );
    expect(screen.getByRole('textbox', { name: 'Search components' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });

  it('should report what is typed', () => {
    const onChange = vi.fn();
    render(
      <SearchField
        value=""
        onChange={onChange}
      />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'mesh' } });
    expect(onChange).toHaveBeenCalledWith('mesh');
  });
});

describe('when the SearchField has a value', () => {
  it('should clear it and keep the focus in the input', () => {
    const onChange = vi.fn();
    render(
      <SearchField
        value="mesh"
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onChange).toHaveBeenCalledWith('');
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });
});

describe('when the SearchField is pressed outside its input', () => {
  it('should focus the input and not let the press take the focus away', () => {
    const { container } = render(
      <SearchField
        value=""
        onChange={vi.fn()}
      />,
    );
    const notCancelled = fireEvent.mouseDown(container.querySelector('svg')!);
    expect(notCancelled).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('should leave a press on the input to the browser, which places the cursor', () => {
    render(
      <SearchField
        value="mesh"
        onChange={vi.fn()}
      />,
    );
    expect(fireEvent.mouseDown(screen.getByRole('textbox'))).toBe(true);
  });
});
