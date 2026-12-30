import React, { useCallback, useEffect, useId, useState } from 'react';
import { VscCode as CodeIcon } from 'react-icons/vsc';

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
      className="CreateScriptModal Modal--glow"
      overlayClassName="CreateScriptModalOverlay"
    >
      <div className="ModalBody">
        <h2 className="ModalTitle">Create New Script</h2>
        <p className="ModalText">A new Script will be placed inside your Scene Assets folder.</p>

        <div className="script-preview">
          <label
            className="label"
            htmlFor={inputId}
          >
            Script File
          </label>
          <div className="icon-container">
            <CodeIcon size={48} />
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

        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={handleClose}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="lg"
            onClick={handleCreate}
            disabled={!scriptName.trim() || !!error}
          >
            Create
          </Button>
        </div>
      </div>
    </Modal>
  );
};

export default CreateScriptModal;
