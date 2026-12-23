import React from 'react';
import { IoClose } from 'react-icons/io5';

import { Button } from '../Button';
import { Modal } from '../Modal';

import type { EditedFile } from '../../lib/sdk/smart-item-updates';

import styles from './SmartItemUpdateModal.module.css';

export type Warnings = {
  adminTools: boolean;
  /** The items that need the multiplayer server, while the scene has it off. */
  needServer: string[];
  editedFiles: EditedFile[];
  lostSettings: { item: string; setting: string }[];
  lostActions: { from: string; to: string; action: string }[];
};

type Props = {
  items: { name: string; copies: number }[];
  warnings: Warnings;
  onClose: () => void;
  /** Closes it too, with the offer still there to come back to. */
  onPostpone: () => void;
  onConfirm: () => void;
};

/** What an update is of, and what the creator may lose or have to set up again with it. */
export const SmartItemUpdateModal: React.FC<Props> = ({
  items,
  warnings,
  onClose,
  onPostpone,
  onConfirm,
}) => {
  const { adminTools, needServer, editedFiles, lostSettings, lostActions } = warnings;
  const hasWarnings =
    adminTools ||
    [needServer, editedFiles, lostSettings, lostActions].some(list => list.length > 0);
  return (
    <Modal
      isOpen
      onRequestClose={onClose}
      className={styles.modal}
      contentLabel="Update smart items"
    >
      <header className={styles.header}>
        <h2 className={styles.title}>Update smart items</h2>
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
        <p>A newer version is available for:</p>
        <ul className={styles.items}>
          {items.map(({ name, copies }, index) => (
            <li key={index}>
              <strong>{name}</strong>
              {copies > 1 && ` (${copies} copies)`}
            </li>
          ))}
        </ul>
        {!hasWarnings && <p>Your settings and placement stay the same.</p>}
        {editedFiles.length > 0 && (
          <>
            <p>You changed these files. The update replaces them, and your changes will be lost:</p>
            <ul>
              {editedFiles.map(({ item, path }) => (
                <li key={`${item}:${path}`}>
                  <strong>{item}</strong>: {path}
                </li>
              ))}
            </ul>
            <p>
              To keep your changes, click <strong>Update later</strong> and copy these files to
              another folder. Then click Update in the notification, which stays open. After the
              update, you can add your changes to the new files.
            </p>
          </>
        )}
        {needServer.length > 0 && (
          <>
            <p>These items now need the multiplayer server, which is off in this scene:</p>
            <ul>
              {needServer.map(name => (
                <li key={name}>
                  <strong>{name}</strong>
                </li>
              ))}
            </ul>
            <p>
              They won&apos;t work until you set{' '}
              <code>&quot;authoritativeMultiplayer&quot;: true</code> in <strong>scene.json</strong>
              . If your own code uses <code>MessageBus</code>, change it first: it doesn&apos;t work
              with the multiplayer server.
            </p>
          </>
        )}
        {adminTools && (
          <p>
            <strong>Admin Tools</strong> works differently in its new version. Your settings are
            copied over, but you may need to configure it again. Check it after the update.
          </p>
        )}
        {lostSettings.length > 0 && (
          <>
            <p>You changed these settings, and the new versions don&apos;t have them:</p>
            <ul>
              {lostSettings.map(({ item, setting }, index) => (
                <li key={index}>
                  <strong>{item}</strong>: {setting}
                </li>
              ))}
            </ul>
          </>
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
          variant="secondary"
          className={styles.action}
          size="sm"
          onClick={onPostpone}
        >
          Update later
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
