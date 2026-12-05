import { Tag } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import type { CurationState } from '@/data/lib/creators/curation'
import styles from '../CollectionStatusPill/CollectionStatusPill.module.css'

export function CurationStatePill({ state }: { state: CurationState }) {
  const { t } = useTranslation()
  return (
    <Tag variant="outlined" className={styles.pill} data-testid="curation-state" data-state={state}>
      {t(`curation_state.${state}`)}
    </Tag>
  )
}
