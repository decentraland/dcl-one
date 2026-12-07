import type { ComponentType } from 'react'
import { TabsBar } from '../../../components/TabsBar/TabsBar'
import type { TabsBarItem, TabsBarLinkProps } from '../../../components/TabsBar/TabsBar'
import styles from './CreatorSubNavView.module.css'

type Props = {
  landing: boolean
  items: readonly TabsBarItem[]
  activeId: string | null
  LinkComponent: ComponentType<TabsBarLinkProps>
}

export function CreatorSubNavView({ landing, items, activeId, LinkComponent }: Props) {
  const tabs = (
    <div className={styles.subnav} data-testid="subnav">
      <TabsBar
        mode="navigation"
        page="create"
        label="Creator Hub sections"
        items={items}
        activeId={activeId}
        LinkComponent={LinkComponent}
      />
    </div>
  )

  if (!landing) return tabs
  return (
    <>
      <div className={styles.field} aria-hidden />
      <div className={styles.topBarSpace} aria-hidden />
      {tabs}
      <div className={styles.heroOffset} aria-hidden />
    </>
  )
}
