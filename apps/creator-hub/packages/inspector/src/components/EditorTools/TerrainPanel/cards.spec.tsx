import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SculptCard, type CardProps } from './cards';

vi.mock('../../../lib/logic/config', async importOriginal => ({
  ...((await importOriginal()) as object),
  getConfig: () => ({ locale: 'es' }),
}));

describe('when the stamps are listed in Spanish', () => {
  afterEach(cleanup);

  it('should translate the built-in ones and keep the names of the imported ones', () => {
    const state = {
      brush: { kind: 'stamp', stamp: 'island', radius: 4, strength: 0.5 },
      stamps: [
        { id: 'island', name: 'Island' },
        { id: 'custom-1', name: 'Island', custom: true },
        { id: 'custom-2', name: 'Rock ## 2', custom: true },
      ],
    } as unknown as CardProps['state'];

    render(
      <SculptCard
        state={state}
        perform={vi.fn()}
        busy={false}
        openMore={vi.fn()}
        more={null}
      />,
    );

    for (const name of ['Isla', 'Island', 'Rock ## 2']) {
      expect(screen.getByRole('radio', { name })).toBeTruthy();
    }
  });
});
