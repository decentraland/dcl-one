import { createRoot } from 'react-dom/client'
import { ShopCard, ShopCataloguePrice } from '@dcl/one-ui'
import '@dcl/one-ui/foundations.css'
import { manaWei } from '../../../shop/model/money'

const card = (mana: bigint) => (
  <ShopCard
    key={String(mana)}
    variant="catalogue"
    data-testid="card"
    name="Moon Miner"
    href="#item"
    creator={{ name: 'Maker' }}
    rarity="legendary"
    rarityLabel="Legendary"
    categoryIcon={<span />}
    priceAlign="bottom"
    badges={<span style={{ width: 26, height: 26 }} />}
    price={
      <ShopCataloguePrice
        price={{ kind: 'mana', mana: manaWei(mana * 10n ** 18n) }}
        network="ethereum"
      />
    }
  />
)

const row = (id: string, width: number, prices: bigint[]) => (
  <div
    data-row={id}
    style={{ display: 'grid', gridTemplateColumns: `repeat(2, ${width}px)`, gap: 16 }}
  >
    {prices.map(card)}
  </div>
)

createRoot(document.getElementById('root')!).render(
  <main style={{ display: 'grid', gap: 16, padding: 16, background: 'var(--dcl-neutrals-shadow)' }}>
    {row('wide', 320, [60n, 100_000n])}
    {row('narrow', 196, [60n, 100_000n])}
    {row('short', 196, [60n])}
  </main>
)
