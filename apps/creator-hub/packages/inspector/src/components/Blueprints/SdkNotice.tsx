import React, { useCallback, useState } from 'react';

import { canUpdateSceneSdk } from '../../lib/sdk/operations/add-asset/scene-sdk';
import { Button } from '../Button';
import { Alert } from '../ui';
import { updateSdk } from './sdk';

import styles from './Blueprints.module.css';

type Status = 'outdated' | 'updating' | 'updated' | 'latest' | 'failed';

const MESSAGES: Record<Status, string> = {
  outdated: 'Blueprints need a newer version of @dcl/sdk than the one in this scene.',
  updating: 'Updating the SDK of this scene…',
  updated: 'The SDK is updated. Close this scene and open it again to use blueprints.',
  latest: 'This scene has the latest @dcl/sdk, and that version doesn’t support blueprints yet.',
  failed: 'Couldn’t update the SDK. Update @dcl/sdk in your scene and open it again.',
};

/** Shown in place of the blueprints when the scene's SDK can't keep them. */
export function SdkNotice() {
  const [status, setStatus] = useState<Status>('outdated');

  const handleUpdate = useCallback(async () => {
    setStatus('updating');
    try {
      setStatus((await updateSdk()) ? 'updated' : 'latest');
    } catch (error) {
      console.error('Failed to update the SDK of the scene:', error);
      setStatus('failed');
    }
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
