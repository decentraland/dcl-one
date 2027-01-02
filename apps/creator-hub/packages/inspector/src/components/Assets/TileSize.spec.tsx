import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { TileSizeProvider, TileSizeSlider, useTileSize } from './TileSize';

const Size = () => <output>{useTileSize()}</output>;

function browser(name: string) {
  return (
    <TileSizeProvider>
      <Size />
      <TileSizeSlider key={name} />
    </TileSizeProvider>
  );
}

describe('TileSizeSlider', () => {
  afterEach(cleanup);

  it('should size the thumbnails', () => {
    render(browser('local'));

    fireEvent.change(screen.getByRole('slider', { name: 'Thumbnail size' }), {
      target: { value: '120' },
    });

    expect(screen.getByRole('status').textContent).toBe('120');
  });

  it('should keep the size when another browser shows its own slider', () => {
    const { rerender } = render(browser('local'));
    fireEvent.change(screen.getByRole('slider'), { target: { value: '120' } });

    rerender(browser('packs'));

    expect(screen.getByRole<HTMLInputElement>('slider').value).toBe('120');
    expect(screen.getByRole('status').textContent).toBe('120');
  });
});
