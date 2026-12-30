import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import { createOperations } from '../../lib/sdk/operations';
import { settlePendingWork } from '../../lib/tools/history';
import { ErrorType, initialState } from '../../redux/data-layer';
import { LevelsProvider } from '.';

const mocks = vi.hoisted(() => ({
  sdk: null as unknown,
  dataLayer: undefined as unknown,
  state: {} as unknown,
  pushNotification: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../hooks/sdk/useHasComponent', () => ({ useHasComponent: () => true }));
vi.mock('../../hooks/useSnackbar', () => ({
  useSnackbar: () => ({ pushNotification: mocks.pushNotification }),
}));
vi.mock('../../lib/logic/config', () => ({
  getConfig: () => ({ experimentalTools: ['dcl.levels'] }),
}));
vi.mock('../../redux/hooks', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: (select: (state: unknown) => unknown) => select(mocks.state),
}));
vi.mock('../../redux/data-layer', async original => ({
  ...((await original()) as object),
  getDataLayerInterface: () => mocks.dataLayer,
}));

const setError = (error?: ErrorType) => {
  mocks.state = {
    app: { assetsCatalog: undefined },
    dataLayer: { ...initialState, error },
    sdk: {},
  };
};

const createDataLayer = (getFilesSizes: () => Promise<unknown>) => ({
  getFilesSizes: vi.fn(getFilesSizes),
});

function openScene() {
  const { engine } = createEngineContext();
  mocks.sdk = { engine, operations: createOperations(engine), components: {} };
  setError();
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the levels of the open scene', () => {
  it('should be read again over a new connection, and not hold undo back meanwhile', async () => {
    openScene();
    const lost = createDataLayer(() => new Promise(() => {}));
    mocks.dataLayer = lost;
    const { rerender } = render(<LevelsProvider />);
    await waitFor(() => expect(lost.getFilesSizes).toHaveBeenCalled());
    const undo = settlePendingWork();

    mocks.dataLayer = undefined;
    setError(ErrorType.Reconnecting);
    rerender(<LevelsProvider />);
    await expect(undo).resolves.toBeUndefined();

    const next = createDataLayer(async () => ({ files: [] }));
    mocks.dataLayer = next;
    setError();
    rerender(<LevelsProvider />);
    await waitFor(() => expect(next.getFilesSizes).toHaveBeenCalled());
  });

  it('should tell the creator when they can’t be read', async () => {
    openScene();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.dataLayer = createDataLayer(async () => {
      throw new Error('disk full');
    });
    render(<LevelsProvider />);
    await waitFor(() =>
      expect(mocks.pushNotification).toHaveBeenCalledWith(
        'error',
        'The levels of this scene could not be brought up to date',
      ),
    );
  });
});
