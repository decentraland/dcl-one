// The Shop's Rankings: the top wearables, emotes, creators and collectors over a period. The design system draws no
// such page, so it is made of its parts: the title as My Favorites draws it, the ranking as tabs, the period as pills,
// the filters as secondary dropdowns and the rows in the shared Table. The caller owns the data, the columns and what is
// chosen; this only draws them.

import { Fragment, useId, type ComponentType, type AnchorHTMLAttributes, type ReactNode, type Ref } from 'react'

import { Dropdown } from '../../components/Dropdown/Dropdown'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { ProfilePic } from '../../components/ProfilePic/ProfilePic'
import type { RarityTagRarity } from '../../components/RarityTag/RarityTag'
import { Tabs } from '../../components/Tabs/Tabs'
import { TabsBar } from '../../components/TabsBar/TabsBar'
import { Tooltip } from '../../components/Tooltip/Tooltip'
import { GeneralInfoButton } from '../../foundations/icons/general'
import styles from './ShopRankings.module.css'

export type ShopRankingsChoice<V extends string> = { value: V; label: string }

export type ShopRankingsFilter = {
  label: string
  value: string
  options: readonly ShopRankingsChoice<string>[]
  onChange: (value: string) => void
}

/** The app's router link, so a name is a client navigation instead of a page load. */
export type ShopRankingsLink = ComponentType<AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>

function PlainLink(props: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return <a {...props} />
}

export function ShopRankingsView<R extends string, P extends string>({
  rankings,
  ranking,
  onRanking,
  periods,
  period,
  onPeriod,
  filters,
  sectionRef,
  children
}: {
  rankings: readonly ShopRankingsChoice<R>[]
  ranking: R
  onRanking: (ranking: R) => void
  periods: readonly ShopRankingsChoice<P>[]
  period: P
  onPeriod: (period: P) => void
  filters: readonly ShopRankingsFilter[]
  sectionRef?: Ref<HTMLElement>
  /** The open ranking: its table, or what stands in for it while it loads or can't be read. */
  children: ReactNode
}) {
  const id = useId()
  return (
    <section className={styles.root} ref={sectionRef} aria-labelledby={`${id}-title`}>
      <header className={styles.head}>
        <h1 id={`${id}-title`} className={styles.title}>
          Rankings
        </h1>
        <p className={styles.note}>Includes only Wearables and Emotes</p>
      </header>
      <TabsBar label="Ranking" variant="plain" scrollable>
        {rankings.map(({ value, label }) => (
          <Tabs
            key={value}
            variant="plain"
            label={label}
            selected={ranking === value}
            id={`${id}-ranking-${value}`}
            aria-controls={`${id}-panel`}
            onClick={() => onRanking(value)}
          />
        ))}
      </TabsBar>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-ranking-${ranking}`} className={styles.panel}>
        <div className={styles.bar}>
          <TabsBar label="Period" variant="pill">
            {periods.map(({ value, label }) => (
              <Tabs
                key={value}
                variant="pill"
                label={label}
                selected={period === value}
                id={`${id}-period-${value}`}
                aria-controls={`${id}-rows`}
                onClick={() => onPeriod(value)}
              />
            ))}
          </TabsBar>
          <div className={styles.filters}>
            {filters.map((filter) => (
              <Dropdown
                key={filter.label}
                variant="secondary"
                label={filter.label}
                value={filter.value}
                options={filter.options}
                onChange={filter.onChange}
              />
            ))}
          </div>
        </div>
        <div role="tabpanel" id={`${id}-rows`} aria-labelledby={`${id}-period-${period}`}>
          {children}
        </div>
      </div>
    </section>
  )
}

/** A column's name with an (i) that explains it on hover and focus. */
export function ShopRankingsColumnName({ children, tip }: { children: string; tip: string }) {
  const tipId = useId()
  return (
    <span className={styles.column}>
      {children}
      <Tooltip content={tip} maxWidth={240} keepInViewport portal>
        <button type="button" className={styles.info} aria-label={`About ${children}`} aria-describedby={tipId}>
          <GeneralInfoButton size={14} aria-hidden />
        </button>
      </Tooltip>
      {/* The tip describes its own wrapper while it is open; this describes the button, always. */}
      <span id={tipId} hidden>
        {tip}
      </span>
    </span>
  )
}

/** The rest of a row in one line, "Epic · 12 sold", which breaks between its parts and never inside one. */
function Detail({ parts }: { parts: readonly string[] }) {
  return (
    <span className={styles.detail}>
      {parts.map((part, i) => (
        <Fragment key={part}>
          {i > 0 ? ' ' : null}
          <span>{i < parts.length - 1 ? `${part} ·` : part}</span>
        </Fragment>
      ))}
    </span>
  )
}

/** A ranked item: its picture, its name and who made it. `detail` is the rest of the row, on a phone. */
export function ShopRankingsItem({
  name,
  href,
  creator,
  image,
  rarity,
  detail,
  LinkComponent = PlainLink
}: {
  name: string
  href: string
  creator: { name: string; href: string }
  image?: string | null
  rarity?: RarityTagRarity
  detail?: readonly string[]
  LinkComponent?: ShopRankingsLink
}) {
  return (
    <span className={styles.who}>
      <ItemThumb image={image} rarity={rarity} size={56} />
      <span className={styles.words}>
        <LinkComponent href={href} className={styles.name}>
          {name}
        </LinkComponent>
        <span className={styles.by}>
          by{' '}
          <LinkComponent href={creator.href} className={styles.link}>
            {creator.name}
          </LinkComponent>
        </span>
        {detail ? <Detail parts={detail} /> : null}
      </span>
    </span>
  )
}

/** A ranked creator or collector. `detail` is the rest of the row, on a phone. */
export function ShopRankingsMember({
  name,
  href,
  address,
  picture,
  detail,
  LinkComponent = PlainLink
}: {
  name: string
  href: string
  address: string
  picture?: string
  detail?: readonly string[]
  LinkComponent?: ShopRankingsLink
}) {
  return (
    <span className={styles.who}>
      <ProfilePic name={name} src={picture} alt="" size={48} fallback="blockie" seed={address} />
      <span className={styles.words}>
        <LinkComponent href={href} className={styles.name}>
          {name}
        </LinkComponent>
        {detail ? <Detail parts={detail} /> : null}
      </span>
    </span>
  )
}
