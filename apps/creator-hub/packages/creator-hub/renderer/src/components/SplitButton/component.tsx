import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import { cx } from '/@/lib/cx';
import Button from '/@/atoms/Button';
import Popover from '/@/atoms/Popover';
import { Tooltip } from '@dcl/one-ui';

import { ChevronDownIcon } from '../Icons';

import styles from './SplitButton.module.css';

export type SplitButtonProps = Omit<ComponentPropsWithoutRef<'button'>, 'children'> & {
  look?: 'primary' | 'secondary';
  startIcon?: ReactNode;
  children?: ReactNode;
  extra: ReactNode;
  tooltip?: string;
  extraTooltip?: string;
  popoverOffset?: number;
  'data-testid'?: string;
};

export type SplitButtonHandle = {
  close: () => void;
};

function withTooltip(
  title: string | undefined,
  disabled: boolean | undefined,
  button: ReactElement,
) {
  if (!title || disabled) return button;
  return (
    <Tooltip
      label={title}
      side="bottom"
      portal
      labelChild
    >
      {button}
    </Tooltip>
  );
}

export const SplitButton = forwardRef<SplitButtonHandle, SplitButtonProps>(function SplitButton(
  { look = 'primary', extra, tooltip, extraTooltip, popoverOffset = 0, className, ...props },
  ref,
) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const toggle = useCallback((event: React.MouseEvent<HTMLElement>) => {
    const target = event.currentTarget;
    setAnchor(previous => (previous ? null : target));
  }, []);
  const close = useCallback(() => setAnchor(null), []);

  useImperativeHandle(ref, () => ({ close }), [close]);

  return (
    <div
      className={cx('SplitButton', className)}
      role="group"
    >
      {withTooltip(
        tooltip,
        props.disabled,
        <Button
          {...props}
          className={`hub-button hub-button--${look}`}
        />,
      )}
      {withTooltip(
        extraTooltip,
        props.disabled,
        <Button
          className={`hub-button hub-button--${look} SplitButton-menu`}
          size="sm"
          disabled={props.disabled}
          aria-label={extraTooltip}
          aria-haspopup="true"
          aria-expanded={anchor !== null}
          onClick={toggle}
        >
          <ChevronDownIcon />
        </Button>,
      )}
      {anchor && (
        <Popover
          open
          anchor={anchor}
          onClose={close}
          placement="bottom-end"
          offset={popoverOffset}
          closeOnEscape={false}
          className={styles.popover}
        >
          {extra}
        </Popover>
      )}
    </div>
  );
});
