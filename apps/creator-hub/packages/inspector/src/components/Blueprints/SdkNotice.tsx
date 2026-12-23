import React, { useCallback, useState } from 'react';

import { canUpdateSceneSdk, updateSceneSdk } from '../../lib/sdk/operations/add-asset/scene-sdk';
import { Button } from '../Button';
import { Alert } from '../ui';
import { MIN_SDK_VERSION } from './sdk';

import styles from './Blueprints.module.css';

type Status = 'outdated' | 'updating' | 'updated' | 'failed';

const MESSAGES: Record<Status, string> = {
  outdated: `Blueprints need @dcl/sdk ${MIN_SDK_VERSION} or newer, and this scene has an older version.`,
  updating: 'Updating the SDK of this scene…',
  updated: 'The SDK is up to date. Close this scene and open it again to use blueprints.',
  failed: 'Couldn’t update the SDK. Update @dcl/sdk in your scene and open it again.',
};

/** Shown in place of the blueprints when the scene's SDK can't keep them. */
export function SdkNotice() {
  const [status, setStatus] = useState<Status>('outdated');

  const handleUpdate = useCallback(async () => {
    setStatus('updating');
    setStatus((await updateSceneSdk(MIN_SDK_VERSION)) ? 'updated' : 'failed');
  }, []);

  return (
    <div className={styles.sdk}>
      <Alert severity={status === 'failed' ? 'error' : status === 'updated' ? 'success' : 'info'}>
        {MESSAGES[status]}
      </Alert>
      {status === 'outdated' && canUpdateSceneSdk() && (
        <Button
          variant="primary"
          size="sm"
          onClick={handleUpdate}
        >
          Update SDK
        </Button>
      )}
    </div>
  );
}
