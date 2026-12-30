import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { t } from '../../lib/i18n';
import { withSdk } from '../../hoc/withSdk';
import { findCopy, findCreateProblem, getPartNames } from '../../lib/sdk/levels';
import { Button } from '../Button';
import { Modal, ModalTitleBar } from '../Modal';
import { Alert, CheckboxField, TextField } from '../ui';
import { useLevels, useMyLevels } from './context';
import { countParts } from './labels';
import { LevelPicture } from './LevelPicture';

import styles from './Dialogs.module.css';

type Props = {
  entities: readonly Entity[];
  /** `isShared`: it is to be saved to My levels too. */
  onCreate: (id: string, name: string, isShared: boolean) => void;
  onClose: () => void;
};

/** Shows what a new level is made of, asks for its name and makes it. */
export const CreateLevelModal = withSdk<Props>(props => {
  const { entities, onCreate, onClose } = props;
  const levels = useLevels();
  // The entities are of the tab that it opened in.
  const [{ sdk, session }] = useState({ sdk: props.sdk, session: levels?.session });
  const tabs = levels?.tabs;
  const [name, setName] = useState(() => {
    const own = entities.length === 1 && sdk.components.Name.getOrNull(entities[0])?.value;
    return own || 'Level'; // untranslated: it is saved in the scene
  });
  const myLevels = useMyLevels();
  const [isShared, setIsShared] = useState(myLevels?.savesNewLevels ?? false);
  const [error, setError] = useState<string | null>(null);
  /** Waiting for the picture, which can take a while, and then writing the file. */
  const [isCreating, setIsCreating] = useState(false);
  const [isWriting, setIsWriting] = useState(false);
  const canCreate = !!session && name.trim() !== '' && !isCreating;

  const [draft] = useState(() =>
    session && !findCreateProblem(sdk.engine, entities) ? session.draft(entities, name) : null,
  );
  const [src, setSrc] = useState<string | null>();
  const picture = useRef<Promise<Uint8Array | null>>(Promise.resolve(null));
  const isClosed = useRef(false);
  useEffect(() => {
    if (!draft || !tabs) return setSrc(null);
    let url: string | null = null;
    let isOpen = true;
    isClosed.current = false;
    picture.current = tabs.takePicture(draft).catch(error => {
      console.error('Failed to take a picture of the new level:', error);
      return null;
    });
    void picture.current.then(bytes => {
      if (!isOpen) return;
      url = bytes && URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
      setSrc(url);
    });
    return () => {
      isOpen = false;
      isClosed.current = true;
      if (url) URL.revokeObjectURL(url);
    };
    // Once, of what it was when the dialog opened.
  }, []);

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (!session || !canCreate) return;
      setError(null);
      setIsCreating(true);
      try {
        // The entities are out of sight until the picture is taken.
        const bytes = await picture.current;
        if (isClosed.current) return;
        setIsWriting(true);
        const top = await session.create(entities, name.trim());
        const id = findCopy(sdk.engine, top)?.link.level;
        if (id === undefined) return onClose();
        if (bytes) await tabs?.setPicture(id, bytes);
        if (myLevels) myLevels.setSavesNewLevels(isShared);
        onCreate(id, name.trim(), !!myLevels && isShared);
      } catch (error) {
        console.error('Failed to create the level:', error);
        setError(error instanceof Error ? error.message : t('The level was not created'));
        setIsCreating(false);
        setIsWriting(false);
      }
    },
    [sdk, session, tabs, myLevels, isShared, canCreate, entities, name, onCreate, onClose],
  );

  const parts = draft ? getPartNames(draft) : [];
  return (
    <Modal
      isOpen
      onRequestClose={isWriting ? undefined : onClose}
      className={`Modal--glow ${styles.dialog}`}
      contentLabel={t('Create level')}
    >
      <ModalTitleBar
        title={t('Create level')}
        onClose={onClose}
        closeDisabled={isWriting}
      />
      <form
        className={`ModalBody ${styles.body}`}
        onSubmit={handleSubmit}
      >
        <div className={styles.about}>
          <LevelPicture
            src={src}
            isLoading={src === undefined}
            className={styles.picture}
          />
          <div className={styles.details}>
            <TextField
              label={t('Name')}
              value={name}
              onChange={event => setName(event.target.value)}
              autoFocus
              autoSelect
            />
            {parts.length > 0 && (
              <span className={styles.parts}>
                {countParts(parts.length)}: {parts.join(', ')}
              </span>
            )}
          </div>
        </div>
        <p className={styles.text}>
          {t('Place it as many times as you want. Change the level and every copy follows.')}
        </p>
        {myLevels && (
          <CheckboxField
            label={<span>{t('Also save to My levels, for your other scenes')}</span>}
            checked={isShared}
            onChange={event => setIsShared(event.target.checked)}
          />
        )}
        {error && <Alert severity="error">{error}</Alert>}
        <div className="ModalActions">
          <Button
            type="button"
            variant="secondary"
            size="lg"
            onClick={onClose}
            disabled={isWriting}
          >
            {t('Cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={!canCreate}
          >
            {isCreating ? t('Creating…') : t('Create')}
          </Button>
        </div>
      </form>
    </Modal>
  );
});
