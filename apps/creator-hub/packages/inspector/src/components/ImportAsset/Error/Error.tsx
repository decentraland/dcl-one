import { useCallback } from 'react';
import { cx } from '../../../lib/utils/cx';

import { InfoTooltip } from '../../ui';
import { formatFileName } from '../utils';

import { Button } from '../../Button';

import type { ValidationError } from '../types';
import type { PropTypes } from './types';

import './Error.css';

export function Error({
  assets,
  errorMessage,
  description,
  primaryAction,
  secondaryAction,
}: PropTypes) {
  const getErrorMessage = useCallback((error: ValidationError): string => {
    switch (error?.type) {
      case 'type':
        return 'File type not supported';
      case 'model':
        return 'The model has some issues';
      case 'size':
        return 'File size is too large';
      default:
        return '';
    }
  }, []);

  return (
    <div className="ImportError ModalBody ModalBody--message">
      <div className="alert-icon"></div>
      <h2 className="ModalTitle">{errorMessage}</h2>
      {description ? <p className="description">{description}</p> : null}
      {assets.some($ => $.error) && (
        <div className="errors">
          {assets.map(
            ($, i) =>
              $.error && (
                <ErrorMessage
                  key={i}
                  asset={$}
                  message={getErrorMessage($.error)}
                />
              ),
          )}
        </div>
      )}
      <div
        className={cx('actions-container', 'ModalActions', {
          'space-between': !!secondaryAction,
          'flex-end': !secondaryAction,
        })}
      >
        {!!secondaryAction && (
          <Button
            variant="secondary"
            size="lg"
            onClick={secondaryAction.onClick}
          >
            {secondaryAction.name}
          </Button>
        )}
        <Button
          variant="primary"
          size="lg"
          onClick={primaryAction.onClick}
        >
          {primaryAction.name}
        </Button>
      </div>
    </div>
  );
}

function ErrorMessage({ asset, message }: { asset: PropTypes['assets'][0]; message: string }) {
  const errorMessage = asset.error?.message;
  // A rejected size is the whole story, so it reads inline; the other types
  // carry long validator output that only belongs in the tooltip.
  const showInline = asset.error?.type === 'dimensions' && !!errorMessage;
  return (
    <span>
      <strong>{formatFileName(asset)}</strong>
      <span className="reason">{showInline ? errorMessage : message}</span>
      {errorMessage && !showInline && (
        <InfoTooltip
          text={errorMessage}
          type="help"
        />
      )}
    </span>
  );
}
