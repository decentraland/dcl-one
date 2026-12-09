// The foundations first: their layer statement then orders dcl.foundations before dcl.components, as in an app.
import '../../foundations/foundations.css'
import { createRoot } from 'react-dom/client'
import { ResultsAssetEntry, ShopSearch, type ShopSearchRow } from '@dcl/one-ui'

// ?state= picks one of Figma searchbar-semi-transparent's open states: results (results-shop), history or not-found
// (the default). Images are https so CardImage draws them; the test never loads them.
const state = new URLSearchParams(location.search).get('state') ?? 'not-found'
const noop = () => {}
const runs = (name: string) =>
  name
    .split(/(Shark)/)
    .filter(Boolean)
    .map((text) => ({ text, match: text === 'Shark' }))
const entry = (
  id: string,
  kind: 'item' | 'collection',
  name: string,
  creator: string
): ShopSearchRow => ({
  id,
  kind,
  section: kind === 'item' ? 'items' : 'collections',
  label: name,
  entry: (
    <ResultsAssetEntry
      product="semiTransparent"
      name={name}
      match={runs(name)}
      creator={`By ${creator}`}
      image={`https://peer.example/${id}.png`}
      rarity="legendary"
    />
  ),
  activate: noop
})
const results: ShopSearchRow[] = [
  entry('item-0', 'item', 'Shark Backpack', 'OHDE'),
  entry('item-1', 'item', 'Shark Suit', 'Eyethentic'),
  entry('item-2', 'item', 'BlockBite Shark', 'Rizk'),
  entry('item-3', 'item', 'Lil Shark Earrings', 'bumbo'),
  entry('item-4', 'item', 'Great White Shark Skin', 'MrMookie'),
  entry('col-0', 'collection', 'BlockBite Shark', 'Rizk'),
  entry('col-1', 'collection', 'Roustan Sparkle Shark Head', 'Roustan'),
  entry('col-2', 'collection', 'RZF Shark Suit', 'RZF'),
  {
    id: 'see-all',
    kind: 'see-all',
    section: 'see-all',
    label: 'See all 18 results',
    activate: noop
  }
]
const recent = ['Volcano', 'Genesis City', 'Wondermine']
const history: ShopSearchRow[] = recent.map((term) => ({
  id: `recent-${term}`,
  kind: 'recent',
  section: 'recent',
  label: term,
  activate: noop
}))

createRoot(document.getElementById('root')!).render(
  <ShopSearch
    inputRef={null}
    value={state === 'history' ? '' : state === 'results' ? 'shark' : 'hat'}
    open
    active={state === 'history' ? 1 : -1}
    recent={state === 'history' ? recent : []}
    rows={state === 'results' ? results : state === 'history' ? history : []}
    loading={false}
    failed={false}
    empty={state === 'not-found'}
    onOpenChange={noop}
    onChange={noop}
    onSubmit={noop}
    onKeyDown={noop}
    onClear={noop}
    onClearRecent={noop}
    onRemoveRecent={noop}
    onRetry={noop}
  />
)
