import { useCallback, useEffect, useId, useState } from 'react';

import { t } from '../../lib/i18n';
import { isValidHttpsUrl } from '../../lib/utils/url';
import { TextField } from '../ui/TextField';
import { Message, MessageType } from '../ui/Message';
import { Modal } from '../Modal';
import { Button } from '../Button';

import './UrlInputModal.css';

export interface UrlInputModalProps {
  isOpen: boolean;
  initialValue?: string;
  onClose: () => void;
  onAccept: (url: string) => void;
}

export function UrlInputModal({
  isOpen,
  initialValue = '',
  onClose,
  onAccept,
}: UrlInputModalProps) {
  const [urlValue, setUrlValue] = useState(initialValue);
  const [error, setError] = useState<string>();
  const errorId = useId();

  useEffect(() => {
    if (isOpen) {
      setUrlValue(initialValue);
      setError(undefined);
    }
  }, [isOpen, initialValue]);

  const handleChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const url = event.target.value;
    setUrlValue(url);
    setError(url && !isValidHttpsUrl(url) ? t('Please enter a valid HTTPS URL') : undefined);
  }, []);

  const handleAccept = useCallback(() => {
    if (!urlValue || !isValidHttpsUrl(urlValue)) {
      setError(t('Please enter a valid HTTPS URL'));
      return;
    }
    onAccept(urlValue);
  }, [urlValue, onAccept]);

  const handleClose = useCallback(() => {
    setUrlValue('');
    setError(undefined);
    onClose();
  }, [onClose]);

  return (
    <Modal
      isOpen={isOpen}
      onRequestClose={handleClose}
      className="Modal--glow"
    >
      <div className="ModalBody ModalBody--message UrlInputModalContent">
        <h2 className="ModalTitle">{t('Enter URL')}</h2>
        <TextField
          size="large"
          label="URL"
          placeholder="https://..."
          value={urlValue}
          onChange={handleChange}
          error={!!error}
          aria-describedby={error ? errorId : undefined}
        />
        {error && (
          <Message
            id={errorId}
            text={error}
            type={MessageType.ERROR}
          />
        )}
        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={handleClose}
          >
            {t('Cancel')}
          </Button>
          <Button
            variant="primary"
            size="lg"
            onClick={handleAccept}
            disabled={!urlValue || !!error}
          >
            {t('Accept')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
