import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import Shortcuts from './Shortcuts';

const setup = () => {
  const actions = { onResetCamera: vi.fn(), onZoomIn: vi.fn(), onZoomOut: vi.fn() };
  render(
    <Shortcuts
      viewport={{ current: null }}
      areaSelect={false}
      {...actions}
    />,
  );
  return actions;
};

afterEach(cleanup);

describe('when hovering a viewport button', () => {
  it.each(['Reset Camera', 'Zoom In', 'Zoom Out', 'View Shortcuts'])(
    'should show the "%s" hint',
    async name => {
      setup();
      expect(screen.queryByText(name)).toBeNull();
      fireEvent.mouseEnter(screen.getByRole('button', { name }).parentElement!);
      expect(await screen.findByText(name)).toBeTruthy();
    },
  );
});

describe('when clicking a viewport button', () => {
  it.each([
    ['Reset Camera', 'onResetCamera'],
    ['Zoom In', 'onZoomIn'],
    ['Zoom Out', 'onZoomOut'],
  ] as const)('should run the action of "%s"', (name, action) => {
    const actions = setup();
    fireEvent.click(screen.getByRole('button', { name }));
    expect(actions[action]).toHaveBeenCalledTimes(1);
  });
});
