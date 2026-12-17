import type { ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Asset as AssetType } from '../../../lib/logic/catalog';
import AssetContainer from './AssetContainer';

vi.mock('../../ui', () => ({
  INFO_TOOLTIP_GAP: 8,
  InfoTooltip: ({
    trigger,
    position,
    open,
    className,
    onOpen,
    onClose,
  }: {
    trigger: ReactNode;
    position: string;
    open: boolean;
    className: string;
    onOpen: () => void;
    onClose: () => void;
  }) => (
    <div
      data-testid="asset-tile"
      data-position={position}
      onMouseEnter={onOpen}
      onMouseLeave={onClose}
    >
      {trigger}
      {open && (
        <span
          data-testid="name-tip"
          className={className}
        />
      )}
    </div>
  ),
}));

vi.mock('./Asset', async () => {
  const { forwardRef } = await import('react');
  return {
    default: forwardRef<HTMLDivElement, { value: { name: string } }>(({ value }, ref) => (
      <div ref={ref}>{value.name}</div>
    )),
  };
});

const smartItem = (author: string): AssetType =>
  ({
    id: 'door',
    name: 'Door',
    category: 'utils',
    tags: [],
    contents: {},
    description: 'Opens on click.',
    author,
    composite: {
      version: 1,
      components: [
        { name: 'a', data: {} },
        { name: 'b', data: {} },
      ],
    },
  }) as unknown as AssetType;

const boxAt = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;

// The catalog header ends 100px down the window and the tile is 80px tall. A one-line name tip is
// 52px tall and a two-line one 72px; either sits 8px from the tile.
const hoverTileInList = (tileTop: number, tipHeight = 52) => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('assets-catalog-header')) return boxAt(40, 60);
    if (this.dataset.testid === 'name-tip') return boxAt(0, tipHeight);
    return boxAt(tileTop, 80);
  });
  render(
    <div className="assets-catalog">
      <div className="assets-catalog-header" />
      <AssetContainer
        value={{ ...smartItem('someone'), composite: undefined } as unknown as AssetType}
      />
    </div>,
  );
  fireEvent.mouseEnter(screen.getByTestId('asset-tile'));
  return screen.getByTestId('asset-tile').dataset.position;
};

const hoverPastTheDelay = () => {
  fireEvent.mouseEnter(screen.getByTestId('asset-tile'));
  act(() => {
    vi.advanceTimersByTime(500);
  });
};

describe('AssetContainer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('when a tile with room above it under the catalog header is hovered', () => {
    it('should show the name above the tile', () => {
      expect(hoverTileInList(160)).toBe('top center');
    });
  });

  describe('when the room above a tile is less than the name tooltip takes', () => {
    it('should show the name below the tile', () => {
      expect(hoverTileInList(147)).toBe('bottom center');
    });
  });

  describe('when a name wraps to two lines with room above the tile for one', () => {
    it('should show the name below the tile', () => {
      expect(hoverTileInList(160, 72)).toBe('bottom center');
    });
  });

  describe('when a name wraps to two lines with room above the tile for both', () => {
    it('should show the name above the tile', () => {
      expect(hoverTileInList(180, 72)).toBe('top center');
    });
  });

  describe("when another tile's taller name tooltip is still open", () => {
    it('should place the name by its own tooltip', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList.contains('assets-catalog-header')) return boxAt(40, 60);
        if (this.dataset.testid !== 'name-tip') return boxAt(160, 80);
        return boxAt(0, this.parentElement?.textContent === 'Gate' ? 52 : 200);
      });
      const tile = (name: string) =>
        ({ ...smartItem('someone'), composite: undefined, name }) as unknown as AssetType;
      render(
        <div className="assets-catalog">
          <div className="assets-catalog-header" />
          <AssetContainer value={tile('Door')} />
          <AssetContainer value={tile('Gate')} />
        </div>,
      );
      const [door, gate] = screen.getAllByTestId('asset-tile');

      fireEvent.mouseEnter(door);
      fireEvent.mouseEnter(gate);

      expect(door.dataset.position).toBe('bottom center');
      expect(gate.dataset.position).toBe('top center');
    });
  });

  describe('when a tile scrolled up against the catalog header is hovered', () => {
    it('should show the name below the tile, clear of the asset pack path', () => {
      expect(hoverTileInList(104)).toBe('bottom center');
    });

    describe('and the window ends where the tooltip would, short of its margin', () => {
      beforeEach(() => {
        vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(104 + 80 + 60);
      });

      it('should show the name to the left of the tile', () => {
        expect(hoverTileInList(104)).toBe('left center');
      });
    });

    describe('and the window leaves the tooltip its margin below the tile', () => {
      beforeEach(() => {
        vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(104 + 80 + 68);
      });

      it('should show the name below the tile', () => {
        expect(hoverTileInList(104)).toBe('bottom center');
      });
    });
  });

  describe('when a smart item made by the Decentraland Foundation is hovered', () => {
    it('should show the Decentraland logomark at 16 pixels next to the author', () => {
      render(<AssetContainer value={smartItem('Decentraland Foundation')} />);

      hoverPastTheDelay();

      const author = screen.getByText('Created by').parentElement;
      const logomark = author?.querySelector('svg');
      expect(author?.textContent).toContain('Decentraland Foundation');
      expect(logomark?.getAttribute('viewBox')).toBe('0 0 54 54');
      expect(logomark?.getAttribute('width')).toBe('16');
      expect(logomark?.getAttribute('height')).toBe('16');
      expect(logomark?.getAttribute('fill')).toBe('currentColor');
    });

    it('should show the item details in a tooltip', () => {
      render(<AssetContainer value={smartItem('Decentraland Foundation')} />);

      hoverPastTheDelay();

      const tooltip = screen.getByRole('tooltip');
      expect(tooltip.textContent).toContain('Opens on click.');
      expect(tooltip.classList.contains('SmartItemTooltip')).toBe(true);
    });

    it('should not show the item details before the delay ends', () => {
      render(<AssetContainer value={smartItem('Decentraland Foundation')} />);

      fireEvent.mouseEnter(screen.getByTestId('asset-tile'));
      act(() => {
        vi.advanceTimersByTime(499);
      });

      expect(screen.queryByText('Created by')).toBeNull();
    });
  });

  describe('when a smart item made by someone else is hovered', () => {
    it('should show the author with no logomark', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify([]), { status: 200 }),
      );
      render(<AssetContainer value={smartItem('0xabc')} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      hoverPastTheDelay();

      const author = screen.getByText('Created by').parentElement;
      expect(author?.textContent).toContain('0xabc');
      expect(author?.querySelector('svg')).toBeNull();
    });
  });
});
