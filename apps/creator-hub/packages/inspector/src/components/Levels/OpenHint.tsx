import React, { useEffect, useRef, useState } from 'react';

import { t } from '../../lib/i18n';
import { withSdk } from '../../hoc/withSdk';
import { findCopy } from '../../lib/sdk/levels';
import { cx } from '../../lib/utils/cx';

import styles from './SelectionBar.module.css';

/** Says beside the pointer that the copy under it can be opened. */
export const OpenHint = withSdk(({ sdk }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [isShown, setIsShown] = useState(false);

  useEffect(() => {
    const { activity } = sdk.renderer;
    const canvas = sdk.renderer.getCanvas?.();
    if (!activity || !canvas) return;
    let stop: (() => void) | null = null;
    // Following what is under the pointer costs the renderer work, so only while it is over it.
    const leave = () => {
      stop?.();
      stop = null;
      setIsShown(false);
    };
    const move = (event: PointerEvent) => {
      if (event.buttons) return leave();
      ref.current?.style.setProperty('--x', `${event.offsetX}px`);
      ref.current?.style.setProperty('--y', `${event.offsetY}px`);
      stop ??= activity.track(target => {
        if (target.kind !== 'pointerTarget') return;
        setIsShown(target.entity !== null && !!findCopy(sdk.engine, target.entity));
      });
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', leave);
    canvas.addEventListener('pointerleave', leave);
    return () => {
      leave();
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerdown', leave);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, [sdk]);

  return (
    <div
      ref={ref}
      className={cx(styles.hint, { [styles.shown]: isShown })}
      aria-hidden
    >
      {t('Double-click to open')}
    </div>
  );
});
