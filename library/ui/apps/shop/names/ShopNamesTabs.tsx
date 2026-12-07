// The web Shop's NAMEs pills (DCL-ONE Figma category-filters, category=names): UNIQUE NAME, a NAME to register,
// and RESALE NAME, the NAMEs others resell. Each is a pill-icon-text (product=web, md): white while selected.

import { MaskIcon } from '../../../components/MaskIcon/MaskIcon'
import uniqueIcon from '../assets/names/web/pill-unique.svg'
import resaleIcon from '../assets/names/web/pill-resale.svg'
import styles from './ShopNamesTabs.module.css'

export type ShopNamesSection = 'unique' | 'resale'

export type ShopNamesTabsProps = {
  section: ShopNamesSection
  onSection: (section: ShopNamesSection) => void
  /** Offers RESALE NAME. Without it (no Marketplace) the row holds UNIQUE NAME alone. */
  resale: boolean
}

export function ShopNamesTabs({ section, onSection, resale }: ShopNamesTabsProps) {
  return (
    <div className={styles.tabs} role="group" aria-label="NAMEs" data-testid="names-tabs">
      <Pill label="Unique NAME" icon={uniqueIcon} selected={section === 'unique'} onClick={() => onSection('unique')} />
      {resale ? (
        <Pill label="Resale NAME" icon={resaleIcon} selected={section === 'resale'} onClick={() => onSection('resale')} />
      ) : null}
    </div>
  )
}

function Pill({ label, icon, selected, onClick }: { label: string; icon: string; selected: boolean; onClick: () => void }) {
  return (
    <button type="button" className={styles.pill} aria-pressed={selected} onClick={onClick}>
      <MaskIcon className={styles.icon} src={icon} size={24} />
      <span>{label}</span>
    </button>
  )
}
