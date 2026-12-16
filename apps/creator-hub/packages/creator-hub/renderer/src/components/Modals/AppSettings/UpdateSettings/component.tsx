import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import Button from '/@/atoms/Button';
import ProgressBar from '/@/atoms/ProgressBar';
import Spinner from '/@/atoms/Spinner';
import Text from '/@/atoms/Text';
import { InfoOutlinedIcon as InfoOutlined } from '/@/atoms/icons-material';
import { t } from '/@/modules/store/translation/utils';
import { useDispatch, useSelector } from '#store';
import { checkForUpdates, downloadUpdate, installUpdate } from '/@/modules/store/settings/slice';
import { Row } from '../../../Row';
import { Column } from '../../../Column';
import { MarkdownRenderer } from '../MarkdownRenderer';

import './styles.css';

interface UpdateButtonProps {
  action: () => void;
  text: string;
  disabled?: boolean;
  busy?: boolean;
  /** `checking` is the neutral button that shows only a spinner, its text kept for its name. */
  look: 'primary' | 'neutral' | 'checking';
}

export const UpdateSettings: React.FC<{ className?: string; autoCheck?: boolean }> = ({
  className = '',
  autoCheck = false,
}) => {
  const dispatch = useDispatch();
  const {
    downloadingUpdate: { progress, finished, isDownloading },
    updateInfo,
    releaseNotes,
    installingUpdate,
  } = useSelector(state => state.settings);

  const checkForUpdatesStatus = useSelector(state => state.settings.checkForUpdates.status);

  const [hasCheckedForUpdates, setHasCheckedForUpdates] = useState(false);

  const shouldShowUpdateAvailable = useMemo(() => {
    return (
      hasCheckedForUpdates &&
      checkForUpdatesStatus === 'succeeded' &&
      updateInfo.available &&
      updateInfo.version
    );
  }, [hasCheckedForUpdates, checkForUpdatesStatus, updateInfo.available, updateInfo.version]);

  // The download shows its progress in place of the button.
  const downloading = isDownloading || (progress > 0 && !finished);
  const downloadTitleId = useId();

  const handleCheckForUpdates = useCallback(() => {
    setHasCheckedForUpdates(true);
    dispatch(checkForUpdates({ autoDownload: false }));
  }, [dispatch]);

  // Entering from the logo menu's "Check for Updates" runs the check immediately,
  // so the user lands on this tab with the result already on its way.
  useEffect(() => {
    if (autoCheck) handleCheckForUpdates();
  }, [autoCheck, handleCheckForUpdates]);

  const handleInstallUpdate = useCallback(async () => {
    dispatch(installUpdate());
  }, []);

  const handleDownloadUpdate = useCallback(async () => {
    dispatch(downloadUpdate());
  }, []);

  const getButtonProps = useCallback((): UpdateButtonProps => {
    if (installingUpdate) {
      return {
        action: () => {},
        text: t('modal.app_settings.update.installing'),
        disabled: true,
        busy: true,
        look: 'primary',
      };
    }

    if (checkForUpdatesStatus === 'loading') {
      return {
        action: () => {},
        text: t('modal.app_settings.update.checking'),
        disabled: true,
        busy: true,
        look: 'checking',
      };
    }

    if (!hasCheckedForUpdates || checkForUpdatesStatus === 'idle') {
      return {
        action: handleCheckForUpdates,
        text: t('modal.app_settings.update.check'),
        look: 'neutral',
      };
    }

    if (updateInfo.available) {
      const buttonText = updateInfo.isDownloaded
        ? t('modal.app_settings.update.install')
        : t('modal.app_settings.update.update');

      return {
        action: updateInfo.isDownloaded ? handleInstallUpdate : handleDownloadUpdate,
        text: buttonText,
        look: 'primary',
      };
    }

    return {
      action: handleCheckForUpdates,
      text: t('modal.app_settings.update.check'),
      look: 'neutral',
    };
  }, [
    installingUpdate,
    checkForUpdatesStatus,
    updateInfo,
    hasCheckedForUpdates,
    handleCheckForUpdates,
    handleDownloadUpdate,
    handleInstallUpdate,
  ]);

  const canInstallNewVersion = useMemo(
    () => updateInfo.available && updateInfo.isDownloaded && hasCheckedForUpdates,
    [updateInfo.available, updateInfo.isDownloaded, hasCheckedForUpdates],
  );

  const buttonProps = getButtonProps();

  const renderStatusMessage = () => {
    if (shouldShowUpdateAvailable && releaseNotes) {
      return (
        <Text
          variant="h6"
          className="update-settings__release-notes-header"
        >
          {t('modal.app_settings.update.update_available')}: v{releaseNotes.version}
        </Text>
      );
    }

    if (
      hasCheckedForUpdates &&
      updateInfo.available === false &&
      checkForUpdatesStatus === 'succeeded'
    ) {
      return (
        <Text
          variant="body1"
          className="update-settings__up-to-date-message"
        >
          {t('modal.app_settings.version.up_to_date')}
        </Text>
      );
    }

    return null;
  };

  const renderReleaseNotes = () => {
    if (!shouldShowUpdateAvailable || !releaseNotes || !releaseNotes.content.length) {
      return null;
    }

    return (
      <div className="update-settings__release-notes">
        <div className="update-settings__release-notes-content">
          {releaseNotes.content.length > 0 && (
            <div className="update-settings__release-notes-section">
              <MarkdownRenderer content={releaseNotes.content} />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <Column className={`update-settings ${className}`}>
      <div className="update-settings__status-area">
        {renderStatusMessage()}
        {renderReleaseNotes()}
      </div>
      {downloading ? (
        <div className="update-settings__download">
          <Text
            variant="h6"
            id={downloadTitleId}
            className="update-settings__download-title"
          >
            {t('modal.app_settings.update.downloading_title')}
          </Text>
          <Text
            variant="body2"
            className="update-settings__download-message"
          >
            <span>{t('modal.app_settings.update.applying')}</span>{' '}
            <span>{t('modal.app_settings.update.dont_close')}</span>
          </Text>
          <div className="update-settings__download-progress">
            <ProgressBar
              value={progress}
              aria-labelledby={downloadTitleId}
              className="update-settings__progress-bar"
            />
            <span className="update-settings__progress-value">{`${Math.round(progress)}%`}</span>
          </div>
        </div>
      ) : (
        <div className="update-settings__button-area">
          <Button
            variant={buttonProps.look === 'primary' ? 'primary' : 'secondary'}
            size="lg"
            className={buttonProps.look === 'checking' ? 'update-settings__checking' : undefined}
            onClick={buttonProps.action}
            disabled={buttonProps.disabled}
            aria-busy={buttonProps.busy}
            startIcon={
              buttonProps.busy && buttonProps.look !== 'checking' ? (
                <Spinner
                  size={16}
                  color="inherit"
                />
              ) : undefined
            }
            fullWidth
          >
            {buttonProps.look === 'checking' && (
              <Spinner
                size={20}
                color="inherit"
                className="update-settings__checking-spinner"
                aria-hidden="true"
              />
            )}
            <span className="update-settings__button-label">{buttonProps.text}</span>
          </Button>
          {canInstallNewVersion && (
            <Row className="update-settings__message-container">
              <InfoOutlined />
              <Text variant="caption">{t('modal.app_settings.update.auto_restart')}</Text>
            </Row>
          )}
        </div>
      )}
    </Column>
  );
};
