import { expectSaga } from 'redux-saga-test-plan';
import * as matchers from 'redux-saga-test-plan/matchers';
import type { IDataLayer } from '..';
import { getAssetCatalog, getActiveDataLayer } from '..';
import { notifySceneEdited } from '../../../lib/rpc/scene/scene-edit-notifier';
import { onHistoryApplied, registerPendingWork } from '../../../lib/tools/history';
import { redoSaga, undoSaga } from './undo-redo';

vi.mock('../../../lib/rpc/scene/scene-edit-notifier', () => ({ notifySceneEdited: vi.fn() }));

const state = ({ canUndo = true, canRedo = true, autosaveEnabled = true } = {}) => ({
  app: { preferences: { autosaveEnabled } },
  dataLayer: { undoRedoState: { canUndo, canRedo } },
});

describe('undo/redo sagas', () => {
  const dataLayer = (type: string) =>
    ({
      undo: vi.fn().mockResolvedValue({ type }),
      redo: vi.fn().mockResolvedValue({ type }),
      getUndoRedoState: vi.fn().mockResolvedValue({ canUndo: true, canRedo: true }),
    }) as unknown as IDataLayer;

  describe('when the undone step changed files together with the scene', () => {
    it('should reload the asset catalog after an undo', () =>
      expectSaga(undoSaga)
        .withState(state())
        .provide([[matchers.call.fn(getActiveDataLayer), dataLayer('composite')]])
        .put(getAssetCatalog())
        .run());

    it('should reload the asset catalog after a redo', () =>
      expectSaga(redoSaga)
        .withState(state())
        .provide([[matchers.call.fn(getActiveDataLayer), dataLayer('composite')]])
        .put(getAssetCatalog())
        .run());
  });

  describe('when the undone step only changed the scene', () => {
    it('should not reload the asset catalog', () =>
      expectSaga(undoSaga)
        .withState(state())
        .provide([[matchers.call.fn(getActiveDataLayer), dataLayer('crdt')]])
        .not.put(getAssetCatalog())
        .run());
  });

  describe('when a tab is still opening', () => {
    it.each([
      ['undo', undoSaga],
      ['redo', redoSaga],
    ] as const)('should %s in that tab, not in what was on screen before', async (step, saga) => {
      const before = dataLayer('crdt');
      const opened = dataLayer('crdt');
      let active = before;
      const stop = registerPendingWork(async () => void (active = opened));
      await expectSaga(saga)
        .withState(state())
        .provide({
          call: (effect, next) => (effect.fn === getActiveDataLayer ? active : next()),
        })
        .run();
      stop();
      expect(opened[step]).toHaveBeenCalledTimes(1);
      expect(before[step]).not.toHaveBeenCalled();
    });
  });

  describe('when an editor tool listens for history steps', () => {
    it('should tell it once the undo and the redo have been applied', async () => {
      const heard = vi.fn();
      const off = onHistoryApplied(heard);
      const layer = dataLayer('file');
      await expectSaga(undoSaga)
        .withState(state())
        .provide([[matchers.call.fn(getActiveDataLayer), layer]])
        .run();
      await expectSaga(redoSaga)
        .withState(state())
        .provide([[matchers.call.fn(getActiveDataLayer), layer]])
        .run();
      off();
      expect(heard).toHaveBeenCalledTimes(2);
      expect(vi.mocked(layer.undo).mock.invocationCallOrder[0]).toBeLessThan(
        heard.mock.invocationCallOrder[0],
      );
    });
  });

  describe('when the save status hears about the step', () => {
    beforeEach(() => {
      vi.mocked(notifySceneEdited).mockClear();
    });

    const run = (saga: typeof undoSaga, options: Parameters<typeof state>[0]) =>
      expectSaga(saga)
        .withState(state(options))
        .provide([[matchers.call.fn(getActiveDataLayer), dataLayer('crdt')]])
        .run();

    it('should report an undo that changes the scene', async () => {
      await run(undoSaga, {});
      expect(notifySceneEdited).toHaveBeenCalledTimes(1);
    });

    it('should report a redo that changes the scene', async () => {
      await run(redoSaga, {});
      expect(notifySceneEdited).toHaveBeenCalledTimes(1);
    });

    it('should not report an undo with nothing to undo', async () => {
      await run(undoSaga, { canUndo: false });
      expect(notifySceneEdited).not.toHaveBeenCalled();
    });

    it('should not report a redo with nothing to redo', async () => {
      await run(redoSaga, { canRedo: false });
      expect(notifySceneEdited).not.toHaveBeenCalled();
    });

    it('should not report a step while autosave is off, since no write follows', async () => {
      await run(undoSaga, { autosaveEnabled: false });
      expect(notifySceneEdited).not.toHaveBeenCalled();
    });
  });
});
