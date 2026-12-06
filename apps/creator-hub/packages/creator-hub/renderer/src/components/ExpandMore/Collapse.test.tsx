import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import Collapse from './Collapse';

function Section() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls="details"
        onClick={() => setOpen(!open)}
      >
        Details
      </button>
      <Collapse
        id="details"
        open={open}
      >
        <a href="#more">More</a>
      </Collapse>
    </>
  );
}

describe('Collapse', () => {
  describe('when the panel is closed', () => {
    it('should hide the panel and its linked content', () => {
      render(<Section />);

      expect(screen.queryByRole('link', { name: 'More' })).toBeNull();
      expect(document.getElementById('details')?.hidden).toBe(true);
    });
  });

  describe('when the trigger changes the open state', () => {
    it('should expose the panel it controls until closed again', () => {
      render(<Section />);
      const trigger = screen.getByRole('button', { name: 'Details' });
      const panel = document.getElementById(trigger.getAttribute('aria-controls') ?? '');

      fireEvent.click(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('link', { name: 'More' })).toBeTruthy();
      expect(panel?.hidden).toBe(false);

      fireEvent.click(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByRole('link', { name: 'More' })).toBeNull();
      expect(panel?.hidden).toBe(true);
    });
  });

  describe('when given the caller’s class', () => {
    it('should keep that class on the panel', () => {
      render(
        <Collapse
          open
          className="mine"
        >
          Body
        </Collapse>,
      );

      expect(screen.getByText('Body').parentElement?.classList.contains('mine')).toBe(true);
    });
  });
});
