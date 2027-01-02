import { useState, useCallback, useEffect } from 'react';
import Checkbox from '/@/atoms/Checkbox';

import { t } from '/@/modules/store/translation/utils';
import { useSettings } from '/@/hooks/useSettings';
import { DialogButton } from '/@/components/DialogButton';
import { Modal } from '../Modal';

interface Props {
  open: boolean;
  onClose: (continued?: boolean) => void;
}

export function WarningModal({ open, onClose }: Props) {
  const { settings, updateAppSettings } = useSettings();
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (open) {
      setIsLoading(false);
      setDontShowAgain(false);
    }
  }, [open]);

  const handleContinue = useCallback(() => {
    if (isLoading) return;
    setIsLoading(true);

    if (dontShowAgain) {
      updateAppSettings({
        ...settings,
        previewOptions: {
          ...settings.previewOptions,
          showWarnings: false,
        },
      });
    }
    onClose(true);
  }, [isLoading, dontShowAgain, settings, updateAppSettings, onClose]);

  return (
    <Modal
      size="tiny"
      open={open}
      title={t('modal.warning.title')}
      subtitle={t('modal.warning.message')}
      actions={
        <>
          <DialogButton
            type="button"
            tone="secondary"
            onClick={() => onClose()}
          >
            {t('modal.warning.cancel')}
          </DialogButton>
          <DialogButton
            type="button"
            tone="primary"
            onClick={handleContinue}
            disabled={isLoading}
          >
            {t('modal.warning.continue')}
          </DialogButton>
        </>
      }
    >
      <Checkbox
        checked={dontShowAgain}
        onChange={setDontShowAgain}
      >
        {t('modal.warning.dont_show_again')}
      </Checkbox>
    </Modal>
  );
}
