import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Generic } from '.';

vi.mock('/@/modules/store/translation/utils', () => ({ t: (id: string) => id }));

describe('Generic', () => {
  afterEach(cleanup);

  it.each(['success', 'info', 'warning', 'error'] as const)(
    'a %s notice takes the tone of its severity',
    severity => {
      render(
        <Generic
          severity={severity}
          message="The scene was saved"
        />,
      );

      expect(screen.getByTestId(`snackbar-generic-${severity}`).dataset.tone).toBe(severity);
    },
  );

  it('a notice of work in progress stays neutral', () => {
    render(
      <Generic
        severity="loading"
        message="Installing"
      />,
    );

    expect(screen.getByTestId('snackbar-generic-loading').dataset.tone).toBe('neutral');
  });
});
