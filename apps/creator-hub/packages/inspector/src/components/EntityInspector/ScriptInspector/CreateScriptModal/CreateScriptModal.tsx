import React, { useCallback, useEffect, useId, useState } from 'react';
import { VscCode as CodeIcon } from 'react-icons/vsc';

import { t } from '../../../../lib/i18n';
import { Modal } from '../../../Modal';
import { TextField } from '../../../ui';
import { Button } from '../../../Button';
import type { Props } from './types';

import './CreateScriptModal.css';

const DEFAULT_SCRIPT_NAME = 'NewScript';

export const CreateScriptModal: React.FC<Props> = ({ isOpen, onClose, onCreate, isValid }) => {
  const [scriptName, setScriptName] = useState(DEFAULT_SCRIPT_NAME);
  const [error, setError] = useState<string | undefined>(undefined);
  const errorId = useId();
  const inputId = useId();

  useEffect(() => {
    if (isOpen) {
      setError(isValid?.(scriptName) || undefined);
    }
  }, [isOpen, isValid, scriptName]);

  const handleCreate = useCallback(() => {
    if (scriptName.trim()) {
      onCreate(scriptName);
      setScriptName(DEFAULT_SCRIPT_NAME);
      setError(undefined);
    }
  }, [scriptName, onCreate]);

  const handleClose = useCallback(() => {
    setScriptName(DEFAULT_SCRIPT_NAME);
    setError(undefined);
    onClose();
  }, [onClose]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      setScriptName(value);
      setError(isValid?.(value) || undefined);
    },
    [isValid],
  );

  return (
    <Modal
      isOpen={isOpen}
      onRequestClose={handleClose}
      className="CreateScriptModal"
      overlayClassName="CreateScriptModalOverlay"
    >
      <div className="CreateScriptModalContent">
        <h2 className="title">{t('Create New Script')}</h2>
        <p className="subtitle">
          {t('A new Script will be placed inside your Scene Assets folder.')}
        </p>

        <div className="script-preview">
          <label
            className="label"
            htmlFor={inputId}
          >
            {t('Script File')}
          </label>
          <div className="icon-container">
            <CodeIcon size={64} />
          </div>
          <TextField
            id={inputId}
            size="large"
            value={scriptName}
            onChange={handleChange}
            error={!!error}
            aria-describedby={error ? errorId : undefined}
          />
          {error && (
            <span
              id={errorId}
              className="error-message"
            >
              {error}
            </span>
          )}
        </div>

        <div className="actions">
          <Button
            variant="secondary"
            size="sm"
            className="cancel-button"
            onClick={handleClose}
          >
            {t('CANCEL')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="create-button"
            onClick={handleCreate}
            disabled={!scriptName.trim() || !!error}
          >
            {t('CREATE')}
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export default CreateScriptModal;
