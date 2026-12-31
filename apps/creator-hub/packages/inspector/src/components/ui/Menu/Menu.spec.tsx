import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { Menu, MenuItem } from '.';

describe('when a Menu is rendered', () => {
  it('should show its header, rows, section title and divider', () => {
    render(
      <Menu
        role="menu"
        aria-label="Entity options"
        header={<span>Header</span>}
      >
        <MenuItem
          type="section-title"
          label="Edit"
        />
        <MenuItem
          role="menuitem"
          label="Rename"
        />
        <MenuItem type="divider" />
        <MenuItem
          role="menuitem"
          label="Delete"
          tone="destructive"
        />
      </Menu>,
    );
    expect(screen.getByRole('menu', { name: 'Entity options' })).toBeTruthy();
    expect(screen.getByText('Header')).toBeTruthy();
    expect(screen.getByText('Edit')).toBeTruthy();
    expect(screen.getAllByRole('menuitem').map(row => row.textContent)).toEqual([
      'Rename',
      'Delete',
    ]);
    expect(screen.getByRole('separator')).toBeTruthy();
  });
});

describe('when a MenuItem is clicked', () => {
  it('should call its handler', () => {
    const onClick = vi.fn();
    render(
      <MenuItem
        role="menuitem"
        label="Rename"
        onClick={onClick}
      />,
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('when a MenuItem is disabled', () => {
  it('should say so to assistive technology', () => {
    render(
      <MenuItem
        role="menuitem"
        label="Rename"
        disabled
      />,
    );
    expect(screen.getByRole('menuitem', { name: 'Rename' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
  });
});

describe('when a MenuItem is checked', () => {
  it('should draw the check before its label', () => {
    const { container } = render(
      <MenuItem
        role="menuitemradio"
        label="Grid"
        checked
      />,
    );
    expect(container.querySelector('svg')).not.toBeNull();
  });
});
