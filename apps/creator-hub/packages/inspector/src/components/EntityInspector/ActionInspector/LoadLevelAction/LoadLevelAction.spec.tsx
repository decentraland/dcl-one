import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Level } from '../../../../lib/sdk/levels';
import { LevelsContext } from '../../../Levels/context';
import { createContextValue } from '../../../Levels/Levels.testing';
import { LoadLevelAction } from '.';
import type { Props } from './types';

const level = (id: string, name: string) => [id, { id, name } as Level] as const;

function setUp(
  value: Props['value'] = {},
  levels = [level('1', 'Tower'), level('2', 'Cave')],
  isLoaded = true,
) {
  const onUpdate = vi.fn();
  const context = createContextValue();
  context.state = { ...context.state, isLoaded, levels: new Map(levels) };
  render(
    <LevelsContext.Provider value={context}>
      <LoadLevelAction
        value={value}
        onUpdate={onUpdate}
      />
    </LevelsContext.Provider>,
  );
  return onUpdate;
}

describe('LoadLevelAction', () => {
  afterEach(cleanup);

  it('should list the levels of the scene by name and give the id of the picked one', () => {
    const onUpdate = setUp();
    fireEvent.click(screen.getByText('Select a level'));
    const names = screen.getAllByText(/^(Tower|Cave)$/).map(option => option.textContent);
    expect(names).toEqual(['Cave', 'Tower']);
    fireEvent.click(screen.getByText('Tower'));
    expect(onUpdate).toHaveBeenCalledWith({ level: '1', onlyForMe: false });
  });

  it('should keep the level when it becomes visible to one player only', () => {
    const onUpdate = setUp({ level: '2' });
    fireEvent.click(screen.getByText('Everyone'));
    fireEvent.click(screen.getByText('Only the player who triggers it'));
    expect(onUpdate).toHaveBeenCalledWith({ level: '2', onlyForMe: true });
  });

  it('should say that the level was deleted', () => {
    setUp({ level: 'gone' });
    expect(screen.getByText('This level was deleted')).toBeTruthy();
  });

  it('should not say what the scene lacks before its levels are read', () => {
    setUp({ level: '1' }, [], false);
    expect(screen.queryByText('This level was deleted')).toBeNull();
    expect(screen.queryByText('The scene has no levels yet')).toBeNull();
  });

  it('should say that there is nothing to load yet', () => {
    setUp({}, []);
    expect(screen.getByText('The scene has no levels yet')).toBeTruthy();
  });
});
