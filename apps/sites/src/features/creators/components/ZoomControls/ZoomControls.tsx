import { AddIcon as ZoomInIcon, RemoveIcon as ZoomOutIcon } from '../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { cx } from '@/data/lib/creators/cx'
import styles from './ZoomControls.module.css'
import type { WearablePreviewController } from '../WearablePreview'

/** Inertial camera-radius nudge per click: Babylon's inertia (0.9) carries it ~10x further, so this moves the camera ~0.25 units. */
export const ZOOM_STEP = 0.075

type Props = {
  controller: WearablePreviewController
  className?: string
  testId?: string
}

export function ZoomControls({ controller, className, testId = 'zoom-controls' }: Props) {
  const { t } = useTranslation()
  const step = (delta: number) => controller.scene.changeZoom(delta).catch(() => undefined)
  return (
    <div className={cx(styles.wrap, className)} data-testid={testId}>
      <button
        className={styles.zoomButton}
        type="button"
        aria-label={t('zoom_controls.in')}
        data-testid={`${testId}-in`}
        onClick={() => void step(ZOOM_STEP)}
      >
        <ZoomInIcon fontSize="small" />
      </button>
      <button
        className={styles.zoomButton}
        type="button"
        aria-label={t('zoom_controls.out')}
        data-testid={`${testId}-out`}
        onClick={() => void step(-ZOOM_STEP)}
      >
        <ZoomOutIcon fontSize="small" />
      </button>
    </div>
  )
}
