import { createPortal } from 'react-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { scrollOnWheel } from './wheel';

describe('scrollOnWheel', () => {
  let scrollBy: Mock;

  const renderPanel = (scroller = '.list') => {
    const handleWheel = scrollOnWheel(scroller);
    render(
      <div
        className="panel"
        onWheel={handleWheel}
      >
        <div className="toolbar">
          <span>Search</span>
          {createPortal(<div className="menu">Option</div>, document.body)}
        </div>
        <div className="list">
          <span>Item</span>
        </div>
      </div>,
    );
  };

  beforeEach(() => {
    scrollBy = vi.fn();
    Element.prototype.scrollBy = scrollBy;
  });

  afterEach(() => {
    cleanup();
  });

  describe('when the wheel turns over a part of the panel outside the list', () => {
    it('should scroll the list by the distance of the wheel', () => {
      renderPanel();

      fireEvent.wheel(screen.getByText('Search'), { deltaY: 120 });

      expect(scrollBy).toHaveBeenCalledTimes(1);
      expect(scrollBy.mock.contexts[0]).toBe(document.querySelector('.list'));
      expect(scrollBy).toHaveBeenCalledWith({ top: 120 });
    });

    it('should scroll it back when the wheel turns the other way', () => {
      renderPanel();

      fireEvent.wheel(screen.getByText('Search'), { deltaY: -40 });

      expect(scrollBy).toHaveBeenCalledWith({ top: -40 });
    });
  });

  describe('when the wheel turns over the list itself', () => {
    it('should leave the scrolling to the list', () => {
      renderPanel();

      fireEvent.wheel(screen.getByText('Item'), { deltaY: 120 });

      expect(scrollBy).not.toHaveBeenCalled();
    });
  });

  describe('when the wheel turns over a menu rendered outside the panel', () => {
    it('should not scroll the list behind it', () => {
      renderPanel();

      fireEvent.wheel(screen.getByText('Option'), { deltaY: 120 });

      expect(scrollBy).not.toHaveBeenCalled();
    });
  });

  describe('when the selector names several lists and the panel shows the second', () => {
    it('should scroll the one the panel has', () => {
      renderPanel('.absent, .list');

      fireEvent.wheel(screen.getByText('Search'), { deltaY: 120 });

      expect(scrollBy.mock.contexts[0]).toBe(document.querySelector('.list'));
    });
  });

  describe('when the panel has no list', () => {
    it('should do nothing', () => {
      renderPanel('.absent');

      expect(() => fireEvent.wheel(screen.getByText('Search'), { deltaY: 120 })).not.toThrow();
      expect(scrollBy).not.toHaveBeenCalled();
    });
  });
});
