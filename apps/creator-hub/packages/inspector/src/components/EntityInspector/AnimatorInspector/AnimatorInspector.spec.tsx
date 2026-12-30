import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { Provider } from 'react-redux';
import { type Mock, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SdkContextValue } from '../../../lib/sdk/context';
import { createInspectorEngine } from '../../../lib/sdk/inspector-engine';
import { createOperations } from '../../../lib/sdk/operations';
import { store } from '../../../redux/store';
import { SdkContext } from '../../SdkProvider';
import AnimatorInspector from './AnimatorInspector';
import { addAnimatorToPlaced } from './utils';

const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
const state = (clip: string, playing = false) => ({
  clip,
  playing,
  weight: 1,
  speed: 1,
  loop: false,
  shouldReset: false,
});

describe('AnimatorInspector', () => {
  let inspector: ReturnType<typeof createInspectorEngine>;
  let entity: Entity;
  let sdk: SdkContextValue;
  let onChange: Mock<() => void>;

  const show = async () => {
    await inspector.engine.update(1);
    inspector.events.on('change', onChange);
    render(
      <Provider store={store}>
        <SdkContext.Provider value={{ sdk } as never}>
          <AnimatorInspector entity={entity} />
        </SdkContext.Provider>
      </Provider>,
    );
    await settle();
  };
  const getClips = () =>
    screen.queryAllByDisplayValue(/idle|walk|old/).map(input => (input as HTMLInputElement).value);
  const getPlaying = () =>
    screen.queryAllByLabelText<HTMLInputElement>('Start Playing').map(input => input.checked);

  beforeEach(() => {
    onChange = vi.fn<() => void>();
    inspector = createInspectorEngine();
    entity = inspector.engine.addEntity();
    inspector.components.GltfContainer.create(entity, { src: 'fox.glb' });
    sdk = {
      ...inspector,
      operations: createOperations(inspector.engine),
      renderer: { getEntityAnimations: async () => [{ name: 'idle' }, { name: 'walk' }] },
    } as unknown as SdkContextValue;
  });

  afterEach(() => {
    cleanup();
    inspector.dispose();
  });

  describe('when an animated item without an Animator is shown', () => {
    beforeEach(show);

    it('should show the first clip playing, as the scene does, and change nothing', () => {
      expect(getClips()).toEqual(['idle', 'walk']);
      expect(getPlaying()).toEqual([true, false]);
      expect(onChange).not.toHaveBeenCalled();
      expect(inspector.components.Animator.has(entity)).toBe(false);
    });

    it('should add the Animator with the first edit', async () => {
      fireEvent.click(screen.getAllByLabelText('Start Playing')[1]);
      await settle();
      expect(inspector.components.Animator.get(entity).states).toMatchObject([
        { clip: 'idle', playing: true, loop: true },
        { clip: 'walk', playing: true },
      ]);
      expect(getPlaying()).toEqual([true, true]);
      expect(onChange).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the values of the Animator are copied and pasted', () => {
    const openMenu = async () => {
      fireEvent.click(screen.getByLabelText('More options'));
      await settle();
    };
    const getItems = () =>
      ['Copy Values', 'Paste Values', 'Reset Values', 'Delete Component'].filter(name =>
        screen.queryByText(name),
      );

    it('should only offer a paste without an Animator, and add one with it', async () => {
      const { Animator } = inspector.components;
      const states = [state('idle'), state('walk', true)];
      vi.stubGlobal('navigator', {
        clipboard: {
          readText: async () =>
            JSON.stringify({ __dclComponent: Animator.componentName, value: { states } }),
        },
      });
      await show();
      await openMenu();
      expect(getItems()).toEqual(['Paste Values']);

      fireEvent.click(screen.getByText('Paste Values'));
      await settle();
      vi.unstubAllGlobals();
      expect(Animator.get(entity).states).toEqual(states);
      expect(getPlaying()).toEqual([false, true]);
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('should offer all of it with an Animator', async () => {
      inspector.components.Animator.create(entity, { states: [state('idle')] });
      await show();
      await openMenu();
      expect(getItems()).toHaveLength(4);
    });
  });

  describe('when the Animator names other clips than the model has', () => {
    beforeEach(async () => {
      inspector.components.Animator.create(entity, { states: [state('old'), state('walk', true)] });
      await show();
    });

    it('should show the clips of the model and change nothing', () => {
      expect(getClips()).toEqual(['idle', 'walk']);
      expect(getPlaying()).toEqual([false, true]);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('should write them with the first edit, and keep the settings of the others', async () => {
      fireEvent.click(screen.getAllByLabelText('Start Playing')[0]);
      await settle();
      expect(inspector.components.Animator.get(entity).states).toMatchObject([
        { clip: 'idle', playing: true },
        { clip: 'walk', playing: true },
      ]);
    });
  });

  describe('when an item was just placed', () => {
    it('should add an Animator that plays nothing', async () => {
      await addAnimatorToPlaced(sdk, entity);
      expect(inspector.components.Animator.get(entity).states).toEqual([
        state('idle'),
        state('walk'),
      ]);
    });

    it('should keep the Animator that it came with', async () => {
      inspector.components.Animator.create(entity, { states: [state('walk', true)] });
      await addAnimatorToPlaced(sdk, entity);
      expect(inspector.components.Animator.get(entity).states).toEqual([state('walk', true)]);
    });

    it.each([
      [
        'the animations fail to load',
        { renderer: { getEntityAnimations: async () => Promise.reject(new Error('x')) } },
      ],
      ['the scene is gone', { components: undefined }],
    ])('should not reject when %s', async (_case, broken) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await expect(addAnimatorToPlaced({ ...sdk, ...broken } as never, entity)).resolves.toBe(
        undefined,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('should add none when it was removed while its model loaded', async () => {
      const added = addAnimatorToPlaced(sdk, entity);
      inspector.engine.removeEntity(entity);
      await added;
      expect(inspector.components.Animator.has(entity)).toBe(false);
    });
  });
});
