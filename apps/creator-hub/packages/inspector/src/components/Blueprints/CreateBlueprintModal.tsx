import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { findCopy, findCreateProblem, getPartNames } from '../../lib/sdk/blueprints';
import { Button } from '../Button';
import { Modal, ModalTitleBar } from '../Modal';
import { Alert, TextField } from '../ui';
import { BlueprintPicture } from './BlueprintPicture';
import { useBlueprints } from './context';
import { countOf } from './labels';

import styles from './Dialogs.module.css';

type Props = {
  entities: readonly Entity[];
  onCreate: (id: string, name: string) => void;
  onClose: () => void;
};

/** Shows what a new blueprint is made of, asks for its name and makes it. */
export const CreateBlueprintModal = withSdk<Props>(({ sdk, entities, onCreate, onClose }) => {
  const blueprints = useBlueprints();
  const session = blueprints?.session;
  const tabs = blueprints?.tabs;
  const [name, setName] = useState(() => {
    const own = entities.length === 1 && sdk.components.Name.getOrNull(entities[0])?.value;
    return own || 'Blueprint';
  });
  const [error, setError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const canCreate = !!session && name.trim() !== '' && !isCreating;

  const [draft] = useState(() =>
    session && !findCreateProblem(sdk.engine, entities) ? session.draft(entities, name) : null,
  );
  const [src, setSrc] = useState<string | null>();
  const picture = useRef<Promise<Uint8Array | null>>(Promise.resolve(null));
  useEffect(() => {
    if (!draft || !tabs) return setSrc(null);
    let url: string | null = null;
    let isOpen = true;
    picture.current = tabs.takePicture(draft).catch(error => {
      console.error('Failed to take a picture of the new blueprint:', error);
      return null;
    });
    void picture.current.then(bytes => {
      if (!isOpen) return;
      url = bytes && URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }));
      setSrc(url);
    });
    return () => {
      isOpen = false;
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
        const top = await session.create(entities, name.trim());
        const id = findCopy(sdk.engine, top)?.link.blueprint;
        if (id === undefined) return onClose();
        if (bytes) await tabs?.setPicture(id, bytes);
        onCreate(id, name.trim());
      } catch (error) {
        console.error('Failed to create the blueprint:', error);
        setError(error instanceof Error ? error.message : 'The blueprint was not created');
        setIsCreating(false);
      }
    },
    [sdk, session, tabs, canCreate, entities, name, onCreate, onClose],
  );

  const parts = draft ? getPartNames(draft) : [];
  return (
    <Modal
      isOpen
      onRequestClose={isCreating ? undefined : onClose}
      className={`Modal--glow ${styles.dialog}`}
      contentLabel="Create blueprint"
    >
      <ModalTitleBar
        title="Create blueprint"
        onClose={onClose}
        closeDisabled={isCreating}
      />
      <form
        className={`ModalBody ${styles.body}`}
        onSubmit={handleSubmit}
      >
        <div className={styles.about}>
          <BlueprintPicture
            src={src}
            isLoading={src === undefined}
            className={styles.picture}
          />
          <div className={styles.details}>
            <TextField
              label="Name"
              value={name}
              onChange={event => setName(event.target.value)}
              autoFocus
              autoSelect
            />
            {parts.length > 0 && (
              <span className={styles.parts}>
                {countOf(parts.length, 'part')}: {parts.join(', ')}
              </span>
            )}
          </div>
        </div>
        <p className={styles.text}>
          Place it as many times as you want. Change the blueprint and every copy follows.
        </p>
        {error && <Alert severity="error">{error}</Alert>}
        <div className="ModalActions">
          <Button
            type="button"
            variant="secondary"
            size="lg"
            onClick={onClose}
            disabled={isCreating}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={!canCreate}
          >
            {isCreating ? 'Creating…' : 'Create'}
          </Button>
        </div>
      </form>
    </Modal>
  );
});
