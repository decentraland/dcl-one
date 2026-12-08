import { useState } from 'react';
import ProgressBar from '/@/atoms/ProgressBar';

import type { DeployUpload } from '/@/lib/deploy';
import type { CancelRejection } from '/@/modules/store/deployment/deploy-api';
import type { TranslationPath } from '/@/modules/store/translation/types';
import { t } from '/@/modules/store/translation/utils';
import { formatSize } from '/@/modules/file';

import Button from '/@/atoms/Button';

import './styles.css';

export type DeployCancel =
  | { kind: 'hidden' }
  | { kind: 'unsupported' }
  | { kind: 'cancelling' }
  | { kind: 'available'; onCancel: () => Promise<CancelRejection | null> };

type Props = {
  upload?: DeployUpload | null;
  cancel: DeployCancel;
};

type CancelRequest = 'idle' | 'sent' | CancelRejection;

const REJECTION_NOTICES: Record<CancelRejection, TranslationPath> = {
  'too-early': 'modal.publish_project.deploy.deploying.progress.cancel_too_early',
  unauthorized: 'modal.publish_project.deploy.deploying.progress.cancel_unauthorized',
};

function getPercent({ sentBytes, totalBytes }: DeployUpload) {
  return totalBytes > 0 ? Math.min(100, Math.round((sentBytes / totalBytes) * 100)) : 0;
}

function getMessage(upload: DeployUpload) {
  switch (upload.stage) {
    case 'checking':
      return t('modal.publish_project.deploy.deploying.progress.checking');
    case 'processing':
      return t('modal.publish_project.deploy.deploying.progress.processing');
    default:
      return t('modal.publish_project.deploy.deploying.progress.uploading', {
        sent: formatSize(upload.sentBytes),
        total: formatSize(upload.totalBytes),
      });
  }
}

export function DeployProgress({ upload, cancel }: Props) {
  const [request, setRequest] = useState<CancelRequest>('idle');

  if (!upload && cancel.kind === 'hidden') return null;

  const determinate = upload?.stage === 'uploading' && upload.totalBytes > 0;

  const handleCancel = async () => {
    if (cancel.kind !== 'available') return;
    setRequest('sent');
    try {
      setRequest((await cancel.onCancel()) ?? 'sent');
    } catch {
      setRequest('idle');
    }
  };

  const cancelling = cancel.kind === 'cancelling' || request === 'sent';
  const notice =
    cancel.kind === 'unsupported'
      ? t('modal.publish_project.deploy.deploying.progress.cancel_unsupported')
      : request === 'too-early' || request === 'unauthorized'
        ? t(REJECTION_NOTICES[request])
        : undefined;

  return (
    <div className="DeployProgress">
      {upload && (
        <div className="upload">
          <ProgressBar
            aria-label={t('modal.publish_project.deploy.deploying.step.uploading')}
            indeterminate={!determinate}
            value={determinate ? getPercent(upload) : undefined}
          />
          <div className="details">
            <span className="message">{getMessage(upload)}</span>
            {upload.totalBatches ? (
              <span className="batches">
                {t('modal.publish_project.deploy.deploying.progress.batches', {
                  completed: upload.completedBatches ?? 0,
                  total: upload.totalBatches,
                })}
              </span>
            ) : null}
          </div>
        </div>
      )}
      {cancel.kind !== 'hidden' && (
        <div className="cancel">
          {notice && (
            <span
              className="notice"
              role="status"
            >
              {notice}
            </span>
          )}
          <Button
            variant="outline"
            className="hub-button hub-button--secondary hub-button--outlined"
            disabled={cancelling || cancel.kind === 'unsupported'}
            onClick={handleCancel}
          >
            {cancelling
              ? t('modal.publish_project.deploy.deploying.actions.cancelling')
              : t('modal.publish_project.deploy.deploying.actions.cancel')}
          </Button>
        </div>
      )}
    </div>
  );
}
