import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Spinner from '/@/atoms/Spinner';

import { TestProviders } from '../../tests/utils/TestProviders';
import { mountThemeStyles } from '../../tests/utils/themeStyles';

function ringOf(spinner: HTMLElement): SVGCircleElement {
  const ring = spinner.querySelector('circle');
  if (!ring) throw new Error('The spinner has no ring');
  return ring;
}

describe('Shared spinner in the renderer', () => {
  describe('when a spec renders the shared spinner', () => {
    it('should draw it with the React of this workspace', () => {
      render(
        <TestProviders>
          <Spinner size={20} />
        </TestProviders>,
      );

      const spinner = screen.getByRole('status', { name: 'Loading' });

      expect(spinner.style.width).toBe('20px');
      expect(spinner.querySelector('svg')?.getAttribute('width')).toBe('20');
    });
  });

  describe('when the app stylesheets are on the page', () => {
    let unmountThemeStyles: () => void;

    beforeEach(() => {
      unmountThemeStyles = mountThemeStyles();
      render(
        <TestProviders>
          <Spinner
            ring="wide"
            label="Wide ring"
          />
          <Spinner label="Atom ring" />
        </TestProviders>,
      );
    });

    afterEach(() => {
      unmountThemeStyles();
    });

    it('should give a spinner with the wide ring a square end and its wider stroke', () => {
      const ring = ringOf(screen.getByRole('status', { name: 'Wide ring' }));

      expect(ring.getAttribute('stroke-linecap')).toBe('butt');
      expect(ring.getAttribute('stroke-width')).toBe('4.091');
    });

    it('should give the default arc a round end', () => {
      const ring = ringOf(screen.getByRole('status', { name: 'Atom ring' }));

      expect(ring.getAttribute('stroke-linecap')).toBe('round');
      expect(ring.getAttribute('stroke-width')).toBe('4');
    });
  });
});
