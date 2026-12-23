import React, { useCallback, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { Button } from '../Button';
import { Modal, ModalTitleBar } from '../Modal';
import { Alert, TextField } from '../ui';
import { useBlueprints } from './context';
import { SdkNotice } from './SdkNotice';

import styles from './Blueprints.module.css';

type Props = {
  entities: readonly Entity[];
  onClose: () => void;
};

/** Asks for the name of a new blueprint and makes it. */
export const CreateBlueprintModal = withSdk<Props>(({ sdk, entities, onClose }) => {
  const blueprints = useBlueprints();
  const session = blueprints?.session;
  const [name, setName] = useState(() => {
    const own = entities.length === 1 && sdk.components.Name.getOrNull(entities[0])?.value;
    return own || 'Blueprint';
  });
  const [error, setError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const canCreate = !!session && name.trim() !== '' && !isCreating;

  const handleSubmit = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (!session || !canCreate) return;
      setError(null);
      setIsCreating(true);
      try {
        await session.create(entities, name.trim());
        onClose();
      } catch (error) {
        console.error('Failed to create the blueprint:', error);
        setError(error instanceof Error ? error.message : 'The blueprint was not created');
        setIsCreating(false);
      }
    },
    [session, canCreate, entities, name, onClose],
  );

  return (
    <Modal
      isOpen
      onRequestClose={isCreating ? undefined : onClose}
      className="Modal--glow"
      contentLabel="Create Blueprint"
    >
      <ModalTitleBar
        title="Create Blueprint"
        onClose={onClose}
        closeDisabled={isCreating}
      />
      {blueprints?.isSdkTooOld ? (
        <div className="ModalBody">
          <SdkNotice />
        </div>
      ) : (
        <form
          className="ModalBody"
          onSubmit={handleSubmit}
        >
          <p className={styles.explanation}>
            Place it as many times as you want. When you change the blueprint, every copy follows.
          </p>
          <TextField
            label="Name"
            value={name}
            onChange={event => setName(event.target.value)}
            autoFocus
            autoSelect
          />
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
      )}
    </Modal>
  );
});
