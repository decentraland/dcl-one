// The in-world Shop's search box on the catalogue (All, Wearables, Emotes): the field, and under it, while the field has
// the focus and some text, its suggestions (ui/ShopSearchSuggestions, DS searchbar-white). The field still searches the
// grid as it is typed into (InWorldShop's debounce), so the suggestions only add shortcuts: an item opens its panel, a
// collection searches by its name, and See all or Enter close them over the results the grid already shows. ArrowDown
// goes into them; Escape closes them first, before the press reaches the HUD; typing opens them again.

import { useEffect, useRef, useState } from 'react'
import { SearchField } from '@hud/design'
import { shortAddr } from '@explorer-core/lib/identity'
import { highlightMatches } from '@shop/discovery/lib/highlight'
import type { CatalogItem } from '@shop/discovery/lib/catalogItem'
import { useCollectionCovers, useSearchSuggestions } from './searchSuggestions'
import { ShopSearchSuggestions, type ShopSearchSuggestionsHandle, type ShopSuggestion } from './ui'

/** How long the typing settles before the suggestions are read. */
const SUGGEST_DEBOUNCE_MS = 200

export function InWorldSearch({
  value,
  onChange,
  placeholder,
  onPickItem,
  resultsCount,
  className
}: {
  value: string
  onChange: (value: string) => void
  placeholder: string
  /** An item picked in the suggestions, as the suggestion has it (the host reads its running sale). */
  onPickItem: (item: CatalogItem) => void
  /** How many results the grid shows for the current text, under its section and filters, once it has them: See all's
   *  number. Null while unknown (See all then has none): the suggestions' own total counts every category. */
  resultsCount: number | null
  className?: string
}): React.JSX.Element {
  const wrap = useRef<HTMLDivElement>(null)
  const panel = useRef<ShopSearchSuggestionsHandle>(null)
  const [open, setOpen] = useState(false)
  const query = value.trim()
  const [settled, setSettled] = useState(query)
  useEffect(() => {
    const t = setTimeout(() => setSettled(query), SUGGEST_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [query])
  const shown = open && query !== ''
  const suggestions = useSearchSuggestions(settled, shown)
  // An answer for an earlier text (kept while the next is read) is shown, but can't be picked.
  const data = suggestions.data
  const stale = suggestions.isPlaceholderData || settled !== query
  const covers = useCollectionCovers(shown ? (data?.collections.map((c) => c.contractAddress) ?? []) : [])

  const focusField = (): void => wrap.current?.querySelector('input')?.focus()
  const label = (name: string): React.ReactNode =>
    highlightMatches(name, settled).map((seg, i) => (seg.match ? <strong key={i}>{seg.text}</strong> : <span key={i}>{seg.text}</span>))
  const by = (address: string, name: string | null): string | undefined => (address || name ? `By ${name || shortAddr(address)}` : undefined)

  const items: ShopSuggestion[] = (data?.items ?? []).map((item) => ({
    id: item.id,
    label: label(item.name),
    title: item.name,
    sub: by(item.creator, item.creatorName),
    thumbnail: item.thumbnail,
    rarity: item.rarity ?? undefined,
    onPick: () => {
      setOpen(false)
      onPickItem(item)
    }
  }))
  const collections: ShopSuggestion[] = (data?.collections ?? []).map((collection, i) => ({
    id: collection.contractAddress,
    label: label(collection.name),
    title: collection.name,
    sub: by(collection.creator, collection.creatorName),
    thumbnail: covers[i]?.thumbnail,
    rarity: covers[i]?.rarity ?? undefined,
    onPick: () => {
      setOpen(false)
      onChange(collection.name)
      focusField()
    }
  }))

  const onKeyDownCapture = (e: React.KeyboardEvent): void => {
    if (!(e.target instanceof HTMLInputElement) || !shown || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' && panel.current?.focusFirst()) e.preventDefault()
    else if (e.key === 'Enter') setOpen(false)
    else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
  }

  return (
    <div
      ref={wrap}
      className={className}
      // Focus coming in opens them; focus handed back from a row (a pick, See all, Escape) leaves them as they are.
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(true)
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false)
      }}
      onKeyDownCapture={onKeyDownCapture}
    >
      <SearchField
        variant="light"
        value={value}
        onChange={(next) => {
          onChange(next)
          setOpen(true)
        }}
        placeholder={placeholder}
      />
      {shown && (
        <ShopSearchSuggestions
          ref={panel}
          query={settled}
          items={items}
          collections={collections}
          total={(data?.total ?? 0) === 0 ? 0 : resultsCount}
          loading={suggestions.isFetching}
          stale={stale}
          failed={suggestions.isError}
          onSeeAll={() => {
            setOpen(false)
            focusField()
          }}
          onRetry={() => void suggestions.refetch()}
          onLeave={focusField}
          onClose={() => {
            setOpen(false)
            focusField()
          }}
        />
      )}
    </div>
  )
}
