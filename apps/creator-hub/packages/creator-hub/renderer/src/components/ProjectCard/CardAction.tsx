import { type MouseEvent, type ReactNode, useCallback } from 'react';
import { Tooltip } from '@dcl/one-ui';
import IconButton from '/@/atoms/IconButton';

export type CardActionProps = { icon: ReactNode; label: string; onClick: () => void };

/** The icon button a card shows on hover (the template card's code button); a click does not reach the card. */
export function CardAction({
  icon,
  label,
  onClick,
  className,
}: CardActionProps & { className?: string }) {
  const handleClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onClick();
    },
    [onClick],
  );

  return (
    <Tooltip
      label={label}
      side="top"
      portal
    >
      <IconButton
        className={className}
        aria-label={label}
        onClick={handleClick}
      >
        {icon}
      </IconButton>
    </Tooltip>
  );
}
