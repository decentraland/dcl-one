import React from 'react';
import { IoClose } from 'react-icons/io5';

import { Button } from '../Button';
import { Modal } from '../Modal';

import styles from './SmartItemUpdateModal.module.css';

export type Warnings = {
  adminTools: boolean;
  lostActions: { from: string; to: string; action: string }[];
};

type Props = {
  warnings: Warnings;
  onClose: () => void;
  onConfirm: () => void;
};

/** What the creator may have to set up again, before the update is made. */
export const SmartItemUpdateModal: React.FC<Props> = ({ warnings, onClose, onConfirm }) => {
  const { adminTools, lostActions } = warnings;
  return (
    <Modal
      isOpen
      onRequestClose={onClose}
      className={styles.modal}
      contentLabel="Before you update"
    >
      <header className={styles.header}>
        <h2 className={styles.title}>Before you update</h2>
        <button
          type="button"
          className={styles.close}
          aria-label="Close"
          onClick={onClose}
        >
          <IoClose size={24} />
        </button>
      </header>
      <div className={styles.body}>
        {adminTools && (
          <p>
            <strong>Admin Tools</strong> works differently in its new version. Your settings are
            copied over, but you may need to configure it again. Check it after the update.
          </p>
        )}
        {lostActions.length > 0 && (
          <>
            <p>These actions aren't in the new versions, so the items that use them will stop:</p>
            <ul>
              {lostActions.map(({ from, to, action }) => (
                <li key={`${from}:${to}:${action}`}>
                  <strong>{from}</strong> runs "{action}" on <strong>{to}</strong>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className={styles.footer}>
        <Button
          variant="secondary"
          className={styles.action}
          size="sm"
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          className={`info ${styles.action}`}
          size="sm"
          onClick={onConfirm}
        >
          Update
        </Button>
      </div>
    </Modal>
  );
};
