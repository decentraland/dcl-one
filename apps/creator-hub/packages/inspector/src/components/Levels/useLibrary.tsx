import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { t } from '../../lib/i18n';
import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import { canOpenDocuments } from '../../lib/data-layer/host';
import { waitForUndo } from '../../lib/data-layer/wait-for-undo';
import type { Documents, LevelSession, LevelsState, MyLevels } from '../../lib/sdk/levels';
import { canHaveMyLevels, createMyLevels, NO_MY_LEVELS, readOverview } from '../../lib/sdk/levels';
import { getDataLayerInterface, refreshUndoRedoState } from '../../redux/data-layer';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';
import { selectAssetCatalog } from '../../redux/app';
import type { CardState, MyLevelsPanel } from './context';
import { getMyCard } from './context';
import { DeleteMyLevelModal } from './DeleteMyLevelModal';
import { drawThumbnail } from './drawThumbnail';
import { GetVersionModal } from './GetVersionModal';
import { getPlacePosition } from './position';
import { useSceneName } from './useSceneName';

type Options = {
  session: LevelSession | null;
  documents: Documents | null;
  /** The levels of the scene. */
  state: LevelsState;
  setCard: (change: Partial<CardState>) => void;
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

type Question = { kind: 'delete' | 'get'; id: string };

const NOT_SUBSCRIBED = () => () => {};
/** The catalog comes again for each file that changes, also for the ones that a save writes. */
const COMPARE_DELAY_MS = 300;

/** The levels that all scenes share, what can be done with them, and the questions these ask. */
export function useLibrary({ session, documents, state, setCard, run }: Options) {
  const { pushNotification } = useSnackbar();
  const scene = useSceneSdk();
  const sceneName = useSceneName();
  const assetCatalog = useAppSelector(selectAssetCatalog);
  const [mine, setMine] = useState<MyLevels | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [isShown, setIsShown] = useState(false);
  const own = useSyncExternalStore(
    mine?.subscribe ?? NOT_SUBSCRIBED,
    mine?.getState ?? (() => NO_MY_LEVELS),
  );
  const { isLoaded } = state;
  const dispatch = useAppDispatch();

  /** For after an edit that wrote files. */
  const refreshUndo = useCallback(() => {
    const dataLayer = getDataLayerInterface();
    if (!dataLayer) return;
    waitForUndo(dataLayer)
      .then(() => dispatch(refreshUndoRedoState()))
      .catch(error => console.error('Failed to look for the undo of a level:', error));
  }, [dispatch]);

  const warnOfMissing = useCallback(
    (name: string, missing: readonly string[]) => {
      if (!missing.length) return;
      void pushNotification(
        'warning',
        t('{name} came without files that My levels lacks', { name }),
        t('It may not look right without {files}', { files: missing.join(', ') }),
      );
    },
    [pushNotification],
  );

  useEffect(() => {
    const dataLayer = getDataLayerInterface();
    if (!session || !documents || !dataLayer || !canOpenDocuments(dataLayer)) return;
    const { fs } = dataLayer;
    if (!canHaveMyLevels(fs)) return;
    const opened = createMyLevels({ fs, session, documents, drawThumbnail });
    setMine(opened);
    return () => {
      opened.dispose();
      setMine(null);
    };
  }, [session, documents]);

  /** Whether the custom items still have to be looked at, as that failed. */
  const areItemsLeft = useRef(false);

  // Not before the scene is there, which the creator is waiting for.
  useEffect(() => {
    if (!mine || !isLoaded) return;
    areItemsLeft.current = false;
    const load = async () => {
      await mine.load();
      await mine.convertItems();
    };
    load().catch(error => {
      areItemsLeft.current = true;
      console.error('Failed to load My levels:', error);
      const description = error instanceof Error ? error.message : undefined;
      void pushNotification('error', t('My levels could not all be loaded'), description);
    });
  }, [mine, isLoaded, pushNotification]);

  // Another window can have changed them while this one was not looked at.
  useEffect(() => {
    if (!mine || !isShown || !isLoaded) return;
    const reload = async () => {
      await mine.load();
      if (!areItemsLeft.current) return;
      await mine.convertItems();
      areItemsLeft.current = false;
    };
    const tryReload = () =>
      void reload().catch(error => console.error('Failed to read My levels again:', error));
    tryReload();
    window.addEventListener('focus', tryReload);
    return () => window.removeEventListener('focus', tryReload);
  }, [mine, isShown, isLoaded]);

  useEffect(() => {
    if (!mine || !isShown || !own.isLoaded) return;
    const timer = setTimeout(() => {
      mine.compare().catch(error => console.error('Failed to compare with My levels:', error));
    }, COMPARE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [mine, isShown, own.isLoaded, own.levels, state.levels, assetCatalog]);

  const panel = useMemo((): MyLevelsPanel | null => {
    if (!mine || !documents) return null;
    const getName = (id: string) => mine.getState().levels.get(id)?.name ?? '';
    /** A card that can't be used: a level, or a custom item that is none yet. */
    const findBad = (id: string) => {
      const { failed, broken } = mine.getState();
      return failed.find(item => item.id === id) ?? broken.find(({ key }) => key === id);
    };

    const save = async (id: string) => {
      const { name, isUpdate, named, missing } = await mine.save(id);
      setCard({ fresh: getMyCard(id), isMineFolded: false });
      const [message, description] = isUpdate
        ? [
            t('{name} updated in My levels', { name }),
            t('Other scenes keep theirs until you update them there'),
          ]
        : [t('{name} saved to My levels', { name }), t('You can place it in all your scenes')];
      void pushNotification('success', message, description);
      if (named.length) {
        void pushNotification(
          'warning',
          t('The code of {name} names files that stay in this scene', { name }),
          t('It may not work elsewhere without {files}', { files: named.join(', ') }),
        );
      }
      if (missing.length) {
        void pushNotification(
          'warning',
          t('{name} was saved without files that are missing here', { name }),
          t('It may not look right without {files}', { files: missing.join(', ') }),
        );
      }
    };

    return {
      ...own,
      setIsShown,
      place: (id, position) =>
        run(async () => {
          const bad = findBad(id);
          if (bad) {
            void pushNotification(
              'warning',
              t('{name} can’t be placed', { name: bad.name }),
              bad.reason,
            );
            return;
          }
          if (!scene) return;
          if (documents.getState().active !== null) {
            void pushNotification(
              'info',
              t('Go back to {scene} to place it', { scene: sceneName }),
            );
            return;
          }
          const { isNew, isOther, missing } = await mine.place(id, () =>
            getPlacePosition(scene, position),
          );
          refreshUndo();
          if (isNew) {
            void pushNotification(
              'success',
              t('{name} is now in {scene}', { name: getName(id), scene: sceneName }),
              t('Change it here without touching your other scenes'),
            );
          } else if (isOther) {
            void pushNotification(
              'info',
              t('Placed this scene’s {name}', { name: session?.getState().levels.get(id)?.name }),
              t('It is different from the one in My levels'),
            );
          }
          warnOfMissing(getName(id), missing);
        }),
      save: id => run(() => save(id)),
      drop: id =>
        run(async () => {
          await mine.compare();
          const { isSame } = mine.getState();
          if (!isSame.get(id)) return save(id);
          void pushNotification('info', t('{name} is already in My levels', { name: getName(id) }));
        }),
      get: id => setQuestion({ kind: 'get', id }),
      rename: (id, name) =>
        run(async () => {
          if (name.trim()) await mine.rename(id, name.trim());
        }),
      remove: id => setQuestion({ kind: 'delete', id }),
      retry: id =>
        run(async () => {
          const before = findBad(id);
          const canUse = await mine.retry(id);
          const bad = findBad(id);
          if (bad) {
            void pushNotification(
              'warning',
              t('{name} still can’t be used', { name: bad.name }),
              bad.reason,
            );
          } else if (canUse && mine.getState().levels.has(id)) {
            setCard({ selected: getMyCard(id), fresh: getMyCard(id) });
            void pushNotification(
              'success',
              t('{name} is now in My levels', { name: getName(id) }),
            );
          } else if (canUse && before) {
            setCard({ selected: null });
            void pushNotification('success', t('{name} can be used again', { name: before.name }));
          }
        }),
      hide: id =>
        run(async () => {
          setCard({ selected: null });
          await mine.hide(id);
        }),
      closeNotice: () => void run(mine.closeNotice),
      setSavesNewLevels: isOn => void run(() => mine.setSavesNewLevels(isOn)),
    };
  }, [
    mine,
    documents,
    session,
    scene,
    sceneName,
    own,
    setCard,
    run,
    pushNotification,
    refreshUndo,
    warnOfMissing,
  ]);

  const handleAnswer = useCallback(() => {
    setQuestion(null);
    if (!mine || !question) return;
    const { kind, id } = question;
    void run(async () => {
      if (kind === 'delete') {
        setCard({ selected: null });
        return mine.remove(id);
      }
      const missing = await mine.get(id);
      refreshUndo();
      warnOfMissing(mine.getState().levels.get(id)?.name ?? '', missing);
      if (!scene) return;
      const copies = readOverview(scene.engine).copies.get(id) ?? [];
      documents?.showChanged(copies.map(({ top }) => top));
    });
  }, [mine, question, scene, documents, setCard, run, refreshUndo, warnOfMissing]);

  const asked = question && own.levels.get(question.id);
  const toDelete =
    question?.kind === 'delete' && (asked ?? own.broken.find(({ key }) => key === question.id));
  const dialog =
    question && toDelete ? (
      <DeleteMyLevelModal
        name={toDelete.name}
        picture={own.pictures.get(question.id)}
        onDelete={handleAnswer}
        onCancel={() => setQuestion(null)}
      />
    ) : asked && mine ? (
      <GetVersionModal
        id={asked.id}
        name={state.levels.get(asked.id)?.name ?? asked.name}
        sceneName={sceneName}
        picture={own.pictures.get(asked.id)}
        others={mine.findChangedAlong(asked.id)}
        onGet={handleAnswer}
        onCancel={() => setQuestion(null)}
      />
    ) : null;
  return { panel, dialog };
}
