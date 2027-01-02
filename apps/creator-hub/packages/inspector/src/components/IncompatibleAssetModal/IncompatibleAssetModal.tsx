import React, { useCallback, useState } from 'react';
import { t, tRich } from '../../lib/i18n';
import { Modal, ModalTitleBar } from '../Modal';
import { Button } from '../Button';
import { Alert } from '../ui';
import type { IncompatibleComponent } from '../../lib/sdk/operations/add-asset/compatibility';

import './IncompatibleAssetModal.css';

const REASON_LABEL: Record<IncompatibleComponent['reason'], string> = {
  missing: ' — not available',
  'outdated-definition': ' — outdated definition',
  'unsupported-script-param': ' — needs a newer Creator Hub',
  'sdk-too-old': ' or newer — this scene has an older version',
};

const isScriptParam = ({ reason }: IncompatibleComponent) => reason === 'unsupported-script-param';
const isSdkTooOld = ({ reason }: IncompatibleComponent) => reason === 'sdk-too-old';

type SdkUpdate = 'idle' | 'updating' | 'updated' | 'failed';

interface Props {
  assetName: string;
  incompatibleComponents: IncompatibleComponent[];
  onClose: () => void;
  /**
   * Updates the scene's SDK, resolving to whether it now satisfies the asset. Offered as a button
   * when the scene's SDK is the only thing in the way. Absent when no host can run the update.
   */
  onUpdateSdk?: () => Promise<boolean>;
}

const IncompatibleAssetModal: React.FC<Props> = ({
  assetName,
  incompatibleComponents,
  onClose,
  onUpdateSdk,
}) => {
  const [sdkUpdate, setSdkUpdate] = useState<SdkUpdate>('idle');
  const needsEditorUpdate = incompatibleComponents.some(isScriptParam);
  const needsNewerSdk = incompatibleComponents.some(isSdkTooOld);
  const needsDependencyUpdate = incompatibleComponents.some(
    c => !isScriptParam(c) && !isSdkTooOld(c),
  );
  // Updating the SDK doesn't help while something else also blocks the asset.
  const canUpdateSdk = !!onUpdateSdk && incompatibleComponents.every(isSdkTooOld);
  const updating = sdkUpdate === 'updating';

  const handleUpdateSdk = useCallback(async () => {
    if (!onUpdateSdk) return;
    setSdkUpdate('updating');
    setSdkUpdate((await onUpdateSdk()) ? 'updated' : 'failed');
  }, [onUpdateSdk]);

  return (
    <Modal
      isOpen
      onRequestClose={updating ? undefined : onClose}
      className="Modal--glow"
    >
      <ModalTitleBar
        title={sdkUpdate === 'updated' ? t('SDK Updated') : t('Dependency Update Required')}
        onClose={onClose}
        closeDisabled={updating}
      />
      <div className="ModalBody">
        {sdkUpdate === 'updated' ? (
          <div className="IncompatibleAssetModalBody">
            <p>
              {tRich(
                'The scene\'s SDK is up to date. Add <strong>"{assetName}"</strong> to the scene again.',
                { assetName, strong: text => <strong>{text}</strong> },
              )}
            </p>
          </div>
        ) : (
          <div className="IncompatibleAssetModalBody">
            {needsNewerSdk && (
              <p>
                {tRich(
                  '<strong>"{assetName}"</strong> needs a newer SDK than this scene has. Update the scene\'s SDK to use this asset. Updating also brings the scene\'s other outdated dependencies to their latest versions.',
                  { assetName, strong: text => <strong>{text}</strong> },
                )}
              </p>
            )}
            {needsDependencyUpdate && (
              <p>
                {tRich(
                  '<strong>"{assetName}"</strong> requires components that are not compatible with your current SDK version. Update your dependencies to use this asset.',
                  { assetName, strong: text => <strong>{text}</strong> },
                )}
              </p>
            )}
            {needsEditorUpdate && (
              <p>
                {tRich(
                  '<strong>"{assetName}"</strong> has settings this version of Creator Hub can\'t edit. Update Creator Hub to use this asset.',
                  { assetName, strong: text => <strong>{text}</strong> },
                )}
              </p>
            )}
            <ul className="IncompatibleComponentList">
              {incompatibleComponents.map(({ name, reason }) => (
                <li key={name}>
                  <code>{name}</code>
                  <span className="IncompatibleReason">{REASON_LABEL[reason]}</span>
                </li>
              ))}
            </ul>
            {sdkUpdate === 'failed' && (
              <Alert
                severity="error"
                className="IncompatibleAssetModalError"
              >
                <span>
                  {tRich(
                    "Couldn't update the SDK automatically. Update <strong>@dcl/sdk</strong> in your scene and try again.",
                    { strong: text => <strong>{text}</strong> },
                  )}
                </span>
              </Alert>
            )}
          </div>
        )}

        <div className="ModalActions">
          <Button
            variant="secondary"
            size="lg"
            onClick={onClose}
            disabled={updating}
          >
            {t('Close')}
          </Button>
          {canUpdateSdk && sdkUpdate !== 'updated' && (
            <Button
              variant="primary"
              size="lg"
              onClick={handleUpdateSdk}
              disabled={updating}
            >
              {updating ? t('Updating…') : t('Update SDK')}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
};

export default React.memo(IncompatibleAssetModal);
