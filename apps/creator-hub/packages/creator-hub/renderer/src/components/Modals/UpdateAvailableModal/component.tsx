import { useCallback, useEffect, useState } from 'react';
import Button from '/@/atoms/Button';
import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';
import { CloseIcon, InfoOutlinedIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { t } from '/@/modules/store/translation/utils';
import InfluencePng from '/assets/images/influence.png';

import { GITHUB_RELEASES_URL } from '/shared/urls';
import { actions } from '/@/modules/store/settings';
import { analytics, misc } from '#preload';
import { useDispatch, useSelector } from '#store';
import { Modal } from '../index';
import { Row } from '../../Row';
import './styles.css';

interface Props {
  open: boolean;
  onClose: () => void;
  version: string;
  /** The release asks every older app to update, so the prompt has no close button. */
  required?: boolean;
}

export function UpdateAvailableModal({ open, onClose, version, required = false }: Props) {
  const dispatch = useDispatch();
  const installing = useSelector(state => state.settings.installingUpdate);
  const [installFailed, setInstallFailed] = useState(false);

  useEffect(() => {
    if (open) void analytics.track('Update Prompt', { action: 'shown', version });
  }, [open]);

  const handleDismiss = useCallback(() => {
    void analytics.track('Update Prompt', { action: 'dismiss', version });
    onClose();
  }, [onClose, version]);

  const handleInstall = useCallback(() => {
    void analytics.track('Update Prompt', { action: 'install', version });
    setInstallFailed(false);
    void dispatch(actions.installUpdate())
      .unwrap()
      .catch(() => setInstallFailed(true));
  }, [dispatch, version]);

  return (
    <Modal
      size="tiny"
      open={open}
    >
      <div className="UpdateAvailableModal">
        {!required && (
          <div className="CloseButtonContainer">
            <IconButton
              aria-label={t('modal.close')}
              onClick={handleDismiss}
            >
              <CloseIcon fontSize="medium" />
            </IconButton>
          </div>
        )}
        <Text variant="h5">{t('modal.app_settings.update.update_available')}</Text>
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
            <Button
              variant="primary"
              className="actionButton"
              disabled={installing}
              aria-busy={installing}
              startIcon={
                installing ? (
                  <Spinner
                    size={16}
                    color="inherit"
                  />
                ) : undefined
              }
              onClick={handleInstall}
            >
              {installing
                ? t('modal.app_settings.update.installing')
                : t('modal.app_settings.update.install')}
            </Button>
            <Row className="update-settings__message-container">
              <InfoOutlinedIcon />
              <Text variant="body2">
                {t(
                  required
                    ? 'modal.app_settings.update.required_notice'
                    : 'modal.app_settings.update.auto_restart',
                )}
              </Text>
            </Row>
            {required && installFailed && (
              <Button
                variant="text"
                onClick={() => void misc.openExternal(`${GITHUB_RELEASES_URL}/${version}`)}
              >
                {t('modal.app_settings.update.install_failed')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
