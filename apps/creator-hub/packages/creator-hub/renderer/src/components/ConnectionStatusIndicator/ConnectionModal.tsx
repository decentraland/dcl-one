import { useCallback, useState, useEffect, useRef } from 'react';
import Spinner from '/@/atoms/Spinner';
import Text from '/@/atoms/Text';
import { SignalWifiOffIcon, RefreshIcon } from '/@/atoms/icons-material';

import { t } from '/@/modules/store/translation/utils';
import { useConnectionStatus } from '/@/hooks/useConnectionStatus';
import { ConnectionStatus } from '/@/lib/connection';
import { DialogButton } from '/@/components/DialogButton';
import { Modal } from '../Modals';
import './modal-styles.css';

const COOLDOWN_MS = 3_000;

interface ConnectionModalProps {
  open: boolean;
  onClose: () => void;
}

export function ConnectionModal({ open, onClose }: ConnectionModalProps) {
  const { checkNow, status } = useConnectionStatus();
  const [isChecking, setIsChecking] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const cooldownIntervalRef = useRef<NodeJS.Timeout>();

  const handleRetry = useCallback(async () => {
    if (isChecking || cooldown > 0) return;

    setIsChecking(true);
    try {
      await checkNow();
    } finally {
      setIsChecking(false);

      setCooldown(COOLDOWN_MS / 1000);
      cooldownIntervalRef.current = setInterval(() => {
        setCooldown(prev => {
          if (prev <= 1) {
            if (cooldownIntervalRef.current) {
              clearInterval(cooldownIntervalRef.current);
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    }
  }, [checkNow, isChecking, cooldown]);

  useEffect(() => {
    return () => {
      if (cooldownIntervalRef.current) {
        clearInterval(cooldownIntervalRef.current);
      }
    };
  }, []);

  // auto-close when connection is restored
  useEffect(() => {
    if (status === ConnectionStatus.ONLINE && open) {
      onClose();
    }
  }, [status, open, onClose]);

  const isDisabled = isChecking || cooldown > 0;

  return (
    <Modal
      size="tiny"
      open={open}
      title={t('connection.offline.title')}
      onClose={(_event, reason) => {
        if (!reason) onClose();
      }}
    >
      <div className="ConnectionModal">
        <div className="icon-container">
          <SignalWifiOffIcon className="icon offline" />
        </div>
        <Text
          variant="body1"
          className="message"
        >
          {t('connection.offline.message')}
        </Text>
        <div className="actions">
          <DialogButton
            type="button"
            tone="primary"
            onClick={handleRetry}
            disabled={isDisabled}
          >
            {isChecking ? (
              <Spinner
                ring="wide"
                role="progressbar"
                size={20}
                color="primary"
              />
            ) : (
              <RefreshIcon />
            )}
            {isChecking
              ? t('connection.offline.checking')
              : cooldown > 0
                ? `${t('connection.offline.retry')} (${cooldown}s)`
                : t('connection.offline.retry')}
          </DialogButton>
        </div>
      </div>
    </Modal>
  );
}
