import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PBTextShape } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useComponentInput } from '../../hooks/sdk/useComponentInput';
import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import { createBlueprintSession } from '../../lib/sdk/blueprints';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import { Block } from '../Block';
import { Container } from '../Container';
import { TextField } from '../ui/TextField';
import { createContextValue } from './Blueprints.testing';
import { BlueprintsContext } from './context';

const mocks = vi.hoisted(() => ({ sdk: null as unknown }));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => mocks.sdk }));
vi.mock('../../lib/sdk/blueprints/switch', async importOriginal => ({
  ...(await importOriginal<object>()),
  areBlueprintsEnabled: () => true,
}));

/** A sign that is a copy of a blueprint, with another text than that has. */
async function openSign() {
  const listeners = new Set<(event: unknown) => void>();
  const { engine, components } = createEngineContext({
    onChangeFunction: (entity, operation, component, value) => {
      for (const listener of [...listeners]) listener({ entity, operation, component, value });
    },
  });
  const files = new Map<string, Uint8Array>();
  const dataLayer = {
    getFilesSizes: async () => ({
      files: [...files].map(([path, content]) => ({ path, size: content.length })),
    }),
    getFilesList: async ({ paths }: { paths: string[] }) => ({
      files: paths.map(path => ({ path, content: files.get(path), success: true, error: '' })),
    }),
    importAsset: async ({ content }: { content: Map<string, Uint8Array> }) => {
      for (const [path, file] of content) files.set(path, file);
      return {};
    },
  };
  const operations = createOperations(engine);
  mocks.sdk = {
    engine,
    components,
    operations,
    events: {
      on: (_: string, listener: (event: unknown) => void) => listeners.add(listener),
      off: (_: string, listener: (event: unknown) => void) => listeners.delete(listener),
    },
  };
  const { TextShape } = components;
  const session = createBlueprintSession({ engine, operations }, dataLayer as never);
  const sign = operations.addChild(ROOT, 'Sign');
  TextShape.create(sign, { text: 'Shop', fontSize: 3 });
  await operations.dispatch();
  await session.create([sign], 'Sign');
  TextShape.getMutable(sign).text = 'Closed';
  await operations.dispatch();

  function Fields() {
    const { getInputProps } = useComponentInput<PBTextShape, { text: string; size: string }>(
      sign,
      TextShape as never,
      ({ text, fontSize }) => ({ text, size: String(fontSize) }),
      ({ text, size }) => ({ text, fontSize: Number(size) }),
    );
    return (
      <Container
        label="Text"
        component={TextShape as never}
        entity={sign}
      >
        <Block label="Words">
          <TextField {...getInputProps('text')} />
        </Block>
        <Block label="Size">
          <TextField {...getInputProps('size')} />
        </Block>
      </Container>
    );
  }
  return { TextShape, operations, session, sign, Fields };
}

const getBlock = (label: string) => screen.getByText(label).closest<HTMLElement>('.Block')!;

describe('the marks on the fields of a copy', () => {
  let sign: Awaited<ReturnType<typeof openSign>>;

  beforeEach(async () => {
    sign = await openSign();
  });
  afterEach(cleanup);

  const show = (isOn = true) => {
    const value = {
      ...createContextValue(),
      session: sign.session,
      state: sign.session.getState(),
    };
    return render(
      <BlueprintsContext.Provider value={isOn ? value : null}>
        <sign.Fields />
      </BlueprintsContext.Provider>,
    );
  };

  it('should mark only the field that was changed, and take the change back', async () => {
    show();
    expect(getBlock('Size').className).not.toContain('changed');
    expect(getBlock('Words').className).toContain('changed');
    fireEvent.click(within(getBlock('Words')).getByRole('button', { name: /^Reset / }));
    await waitFor(() => expect(sign.TextShape.get(sign.sign).text).toBe('Shop'));
    await waitFor(() => expect(getBlock('Words').className).not.toContain('changed'));
  });

  it('should mark a field as soon as it changes', async () => {
    show();
    await act(async () => {
      sign.TextShape.getMutable(sign.sign).fontSize = 9;
      await sign.operations.dispatch();
    });
    await waitFor(() => expect(getBlock('Size').className).toContain('changed'));
  });

  it('should say on the header of a component how much was changed in it', () => {
    show();
    expect(screen.getByRole('img', { name: '1 change on this copy only' })).toBeTruthy();
  });

  it('should show nothing while blueprints are off', () => {
    show(false);
    expect(document.querySelector('.changed')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Reset / })).toBeNull();
  });
});
