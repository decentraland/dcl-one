import { useCallback, useEffect } from 'react';
import Spinner from '/@/atoms/Spinner';
import { InfoOutlinedIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';
import InfluencePng from '/assets/images/influence.png';

import { actions } from '/@/modules/store/settings';
import { analytics } from '#preload';
import { useDispatch, useSelector } from '#store';
import { DialogButton } from '/@/components/DialogButton';
import { Modal } from '../index';
import { Row } from '../../Row';
import './styles.css';

interface Props {
  open: boolean;
  onClose: () => void;
  version: string;
}

export function UpdateAvailableModal({ open, onClose, version }: Props) {
  const dispatch = useDispatch();
  const installing = useSelector(state => state.settings.installingUpdate);

  useEffect(() => {
    if (open) void analytics.track('Update Prompt', { action: 'shown', version });
  }, [open]);

  const handleDismiss = useCallback(() => {
    void analytics.track('Update Prompt', { action: 'dismiss', version });
    onClose();
  }, [onClose, version]);

  return (
    <Modal
      size="tiny"
      open={open}
      title={t('modal.app_settings.update.update_available')}
      onClose={(_event, reason) => {
        if (!reason) handleDismiss();
      }}
    >
      <div className="UpdateAvailableModal">
        <Text
          variant="body1"
          className="version"
        >
          {t('modal.app_settings.version.label', { version })}
        </Text>
        <div className="ImageButtonContainer">
          <img
            src={InfluencePng}
            alt="Update available"
          />
          <div className="ButtonContainer">
            <DialogButton
              type="button"
              tone="primary"
              disabled={installing}
              aria-busy={installing}
              onClick={() => {
                void analytics.track('Update Prompt', { action: 'install', version });
                dispatch(actions.installUpdate());
              }}
            >
              {installing && (
                <Spinner
                  aria-hidden
                  size={16}
                  color="inherit"
                />
              )}
              {installing
                ? t('modal.app_settings.update.installing')
                : t('modal.app_settings.update.install')}
            </DialogButton>
            <Row className="update-settings__message-container">
              <InfoOutlinedIcon />
              <Text variant="body2">{t('modal.app_settings.update.auto_restart')}</Text>
            </Row>
          </div>
        </div>
      </div>
    </Modal>
  );
}
