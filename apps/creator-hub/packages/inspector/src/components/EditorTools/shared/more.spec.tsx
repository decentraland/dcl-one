import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MoreSection, moreSettingsName } from './more';

const Section: React.FC<{ changed?: boolean; initialOpen?: boolean }> = ({
  changed = false,
  initialOpen = false,
}) => {
  const [open, setOpen] = useState(initialOpen);
  return (
    <MoreSection
      open={open}
      changed={changed}
      onToggle={() => setOpen(!open)}
    >
      <label>
        Falloff
        <input />
      </label>
    </MoreSection>
  );
};

describe('when showing a tool\'s "More settings" section', () => {
  it('should start closed, with its settings out of the page', () => {
    render(<Section />);

    const row = screen.getByRole('button', { name: 'More settings' });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Falloff')).toBeNull();
  });

  it('should open and close in place when its row is pressed', () => {
    render(<Section />);
    const row = screen.getByRole('button', { name: 'More settings' });

    fireEvent.click(row);

    expect(row.getAttribute('aria-expanded')).toBe('true');
    const group = screen.getByRole('group', { name: 'More settings' });
    expect(row.getAttribute('aria-controls')).toBe(group.id);
    expect(screen.getByLabelText('Falloff')).toBeTruthy();

    fireEvent.click(row);

    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('Falloff')).toBeNull();
  });

  it('should toggle on Space as well as Enter, whatever else listens for Space', () => {
    let pageSaw = 0;
    const listener = () => pageSaw++;
    document.body.addEventListener('keydown', listener);
    render(<Section />);
    const row = screen.getByRole('button', { name: 'More settings' });

    fireEvent.keyDown(row, { key: ' ' });

    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(pageSaw).toBe(0);
    document.body.removeEventListener('keydown', listener);
  });

  describe("and one of its settings differs from a new terrain's", () => {
    it('should say so on the closed row', () => {
      render(<Section changed />);

      expect(screen.getByRole('button', { name: 'More settings, some changed' })).toBeTruthy();
    });

    it('should drop the mark while the section is open', () => {
      render(
        <Section
          changed
          initialOpen
        />,
      );

      expect(screen.getByRole('button', { name: 'More settings' })).toBeTruthy();
    });
  });
});

describe('when naming the "More settings" row', () => {
  it('should say when a closed section hides a changed setting', () => {
    expect(moreSettingsName(true)).toBe('More settings, some changed');
    expect(moreSettingsName(false)).toBe('More settings');
  });
});
