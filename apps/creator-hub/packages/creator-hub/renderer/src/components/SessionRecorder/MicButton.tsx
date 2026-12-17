import IconButton from '/@/atoms/IconButton';
import Spinner from '/@/atoms/Spinner';
import { Tooltip } from '@dcl/one-ui';
import { LIGHT_REGULAR_TOOLTIP } from '/@/themes/tooltip';

import { t } from '/@/modules/store/translation/utils';
import { MicrophoneOnIcon } from '../Icons';
import styles from './ComposerRecorder.module.css';

type Props = {
  /** Pressed: the microphone and the editor's capture are coming up. */
  starting: boolean;
  disabled: boolean;
  onClick: () => void;
};

/** The composer's Record button, beside Send. */
export function MicButton({ starting, disabled, onClick }: Props) {
  const label = t('editor.recording.record_tooltip');
  return (
    <Tooltip
      {...LIGHT_REGULAR_TOOLTIP}
      label={label}
      side="top"
      portal
      keepInViewport
    >
      <IconButton
        className={styles.round}
        aria-label={label}
        disabled={disabled || starting}
        onClick={onClick}
        data-testid="editor-record-button"
        data-recording-ignore
      >
        {starting ? (
          <Spinner
            ring="wide"
            size={14}
            color="inherit"
            role="progressbar"
            label={t('editor.recording.starting')}
          />
        ) : (
          <MicrophoneOnIcon className={styles.micIcon} />
        )}
      </IconButton>
    </Tooltip>
  );
}
