import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Entity } from '@dcl/ecs';

import type { Documents } from '../../lib/sdk/blueprints';
import { NO_DOCUMENTS } from '../../lib/sdk/blueprints';
import { setUnsavedBlueprint } from '../../lib/logic/unsaved-blueprint';
import type { BlueprintTabs } from './context';
import { UnsavedChangesModal } from './UnsavedChangesModal';

type Options = {
  documents: Documents | null;
  /** Whether the blueprints of the scene are known. */
  isLoaded: boolean;
  run: (edit: () => Promise<unknown>) => Promise<void>;
};

type Question = {
  id: string;
  name: string;
  /** Goes on once the creator chose to save, or not to. */
  onAnswer: (isSaved: boolean) => Promise<void>;
  onCancel?: () => void;
};

const NOT_SUBSCRIBED = () => () => {};

/** What the tabs show and do, and the question they can ask. */
export function useTabs({ documents, isLoaded, run }: Options) {
  const state = useSyncExternalStore(
    documents?.subscribe ?? NOT_SUBSCRIBED,
    documents?.getState ?? (() => NO_DOCUMENTS),
  );
  const [question, setQuestion] = useState<Question | null>(null);

  useEffect(() => {
    if (documents && isLoaded) void run(documents.restore);
  }, [documents, isLoaded, run]);

  const tabs = useMemo((): BlueprintTabs | null => {
    if (!documents) return null;
    const getTab = (id: string) => documents.getState().tabs.find(tab => tab.id === id);

    /** Goes on with `id` saved or not, as the creator wants. */
    const askToSave = (id: string, next: () => Promise<void>) =>
      void run(async () => {
        const isDirty = await documents.isDirty(id);
        const tab = getTab(id);
        if (!tab || !isDirty) return next();
        setQuestion({
          id,
          name: tab.name,
          onAnswer: async isSaved => {
            if (isSaved) await documents.save(id);
            await next();
          },
        });
      });

    return {
      ...state,
      document: documents.getActive(),
      documents: documents.getAll(),
      open: (id: string, top?: Entity) => void run(() => documents.open(id, top)),
      show: id => void run(() => documents.activate(id)),
      save: () => {
        const { active } = documents.getState();
        if (active !== null) void run(() => documents.save(active));
      },
      discard: () => {
        const { active } = documents.getState();
        if (active !== null) void run(async () => documents.discard(active));
      },
      applyToBlueprint: documents.applyToBlueprint,
      takePicture: documents.takePicture,
      setPicture: documents.setPicture,
      showChanged: documents.showChanged,
      close: id => askToSave(id, () => documents.close(id)),
      leaveToPlay: play => {
        const { active } = documents.getState();
        const leave = async () => {
          await documents.activate(null);
          play();
        };
        // Also from the scene: a blueprint can be on its way to the screen.
        if (active === null) void run(leave);
        else askToSave(active, leave);
      },
    };
  }, [documents, state, run]);

  useEffect(() => {
    if (!documents) return;
    const getUnsaved = () => {
      const { tabs, active } = documents.getState();
      return tabs.find(tab => tab.id === active && tab.isDirty);
    };
    return setUnsavedBlueprint({
      isShown: () => documents.getState().active !== null,
      isUnsaved: () => !!getUnsaved(),
      ask: () =>
        new Promise(resolve => {
          const tab = getUnsaved();
          if (!tab) return resolve(true);
          setQuestion({
            ...tab,
            onAnswer: async isSaved => {
              try {
                if (isSaved) await documents.save(tab.id);
                resolve(true);
              } catch (error) {
                resolve(false);
                throw error;
              }
            },
            onCancel: () => resolve(false),
          });
        }),
    });
  }, [documents]);

  const answer = useCallback(
    (isSaved: boolean) => {
      setQuestion(null);
      if (question) void run(() => question.onAnswer(isSaved));
    },
    [question, run],
  );

  const dialog = question && (
    <UnsavedChangesModal
      id={question.id}
      name={question.name}
      onSave={() => answer(true)}
      onDiscard={() => answer(false)}
      onCancel={() => {
        setQuestion(null);
        question.onCancel?.();
      }}
    />
  );
  return { tabs, dialog };
}
