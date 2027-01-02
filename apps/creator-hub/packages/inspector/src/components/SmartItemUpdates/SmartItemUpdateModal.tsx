import React from 'react';
import { IoClose } from 'react-icons/io5';

import { t, tRich } from '../../lib/i18n';
import { Button } from '../Button';
import { Modal } from '../Modal';

import type { EditedFile } from '../../lib/sdk/smart-item-updates';

import styles from './SmartItemUpdateModal.module.css';

export type Warnings = {
  adminTools: boolean;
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
  const { adminTools, editedFiles, lostSettings, lostActions } = warnings;
  const hasWarnings =
    adminTools || [editedFiles, lostSettings, lostActions].some(list => list.length > 0);
  return (
    <Modal
      isOpen
      onRequestClose={onClose}
      className={styles.modal}
      contentLabel={t('Update smart items')}
    >
      <header className={styles.header}>
        <h2 className={styles.title}>{t('Update smart items')}</h2>
        <button
          type="button"
          className={styles.close}
          aria-label={t('Close')}
          onClick={onClose}
        >
          <IoClose size={24} />
        </button>
      </header>
      <div className={styles.body}>
        <p>{t('A newer version is available for:')}</p>
        <ul className={styles.items}>
          {items.map(({ name, copies }, index) => (
            <li key={index}>
              <strong>{name}</strong>
              {copies > 1 && (
                <> {t('({count, plural, one {# copy} other {# copies}})', { count: copies })}</>
              )}
            </li>
          ))}
        </ul>
        {!hasWarnings && <p>{t('Your settings and placement stay the same.')}</p>}
        {editedFiles.length > 0 && (
          <>
            <p>
              {t(
                'You changed these files. The update replaces them, and your changes will be lost:',
              )}
            </p>
            <ul>
              {editedFiles.map(({ item, path }) => (
                <li key={`${item}:${path}`}>
                  <strong>{item}</strong>: {path}
                </li>
              ))}
            </ul>
            <p>
              {tRich(
                'To keep your changes, click <strong>Update later</strong> and copy these files to another folder. Then click Update in the notification, which stays open. After the update, you can add your changes to the new files.',
                { strong: text => <strong>{text}</strong> },
              )}
            </p>
          </>
        )}
        {adminTools && (
          <p>
            {tRich(
              '<strong>Admin Tools</strong> works differently in its new version. Your settings are copied over, but you may need to configure it again. Check it after the update.',
              { strong: text => <strong>{text}</strong> },
            )}
          </p>
        )}
        {lostSettings.length > 0 && (
          <>
            <p>{t("You changed these settings, and the new versions don't have them:")}</p>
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
            <p>
              {t("These actions aren't in the new versions, so the items that use them will stop:")}
            </p>
            <ul>
              {lostActions.map(({ from, to, action }) => (
                <li key={`${from}:${to}:${action}`}>
                  {tRich('<strong>{from}</strong> runs "{action}" on <strong>{to}</strong>', {
                    from,
                    action,
                    to,
                    strong: text => <strong>{text}</strong>,
                  })}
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
          {t('Cancel')}
        </Button>
        <Button
          variant="secondary"
          className={styles.action}
          size="sm"
          onClick={onPostpone}
        >
          {t('Update later')}
        </Button>
        <Button
          variant="primary"
          className={`info ${styles.action}`}
          size="sm"
          onClick={onConfirm}
        >
          {t('Update')}
        </Button>
      </div>
    </Modal>
  );
};
