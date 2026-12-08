// The item panel beside the grid while an item is selected: the heart (saved or not), the item on its rarity's glow, price (with the MANA equivalent for a buyer shown MANA), rarity and stock, creator, description and what it hides, and what can be done here.
// A primary sale priced in credits is bought in-world; anything else (a resale, MANA only, not for sale) is offered on the web Shop's item page.

import type { CardPrice } from '@shop/discovery/cardPrice'
import { formatMana, formatManaPrice, type ManaWei } from '@shop/model/money'
import { GeneralClose, GeneralFavorites, GeneralFavoritesFilled, GeneralPolygonMana, MaskIcon, ShopDiscountBadge } from '@dcl/one-ui'
import hiddenIcon from '@hud/assets/backpack/icon-hidden.webp'
import cartIcon from '../assets/cart.svg'
import externalIcon from '../assets/external.svg'
import { buyableInWorld, PriceTag } from './PriceTag'
import { pressedWith, type PressedWith } from './pressedWith'
import styles from './ShopItemPanel.module.css'

export interface ShopItemHide {
  key: string
  label: string
  icon: React.ReactNode
}

export interface ShopItemPanelProps {
  name: string
  thumbnail?: string | null
  art?: React.ReactNode
  rarity: string
  tag?: string
  icon: React.ReactNode
  price: CardPrice
  discount?: string
  network?: 'ethereum' | 'polygon'
  manaPrice?: ManaWei | null
  stock?: string
  creator?: { name: string; picture?: string | null; color: string }
  description?: string
  hides?: readonly ShopItemHide[]
  favourite?: boolean
  saved?: boolean
  onSave?: () => void
  onClose: () => void
  onOpenOnWeb?: () => void
  onBuy?: (input: PressedWith) => void
  onAddToCart?: () => void
}

export function ShopItemPanel({
  name,
  thumbnail,
  art,
  rarity,
  tag,
  icon,
  price,
  discount,
  network,
  manaPrice,
  stock,
  creator,
  description,
  hides = [],
  favourite = true,
  saved = false,
  onSave,
  onClose,
  onOpenOnWeb,
  onBuy,
  onAddToCart
}: ShopItemPanelProps): React.JSX.Element {
  return (
    <aside className={styles.panel} data-rarity={rarity} aria-label={name}>
      {favourite && (
        <button
          type="button"
          className={styles.favourite}
          aria-label={saved ? 'Remove from favourites' : 'Add to favourites'}
          aria-pressed={saved}
          data-on={saved || undefined}
          disabled={onSave == null}
          onClick={onSave}
        >
          {saved ? <GeneralFavoritesFilled size={30} aria-hidden="true" /> : <GeneralFavorites size={30} aria-hidden="true" />}
        </button>
      )}
      <button type="button" className={styles.close} aria-label="Close item" onClick={onClose}>
        <GeneralClose size={30} aria-hidden="true" />
      </button>
      <div className={styles.image}>{art ?? (thumbnail && <img src={thumbnail} alt="" />)}</div>
      <div className={styles.info}>
        <div className={styles.title}>
          <span className={styles.name}>
            {icon}
            <span>{name}</span>
          </span>
          <span className={styles.prices}>
            <span className={styles.price}>
              {/* Credits with the design's full-colour coin (Figma shop/credits-coin). */}
              <PriceTag price={price} size={24} coin="full" network={network} />
            </span>
            {price.kind === 'credits' && manaPrice != null && manaPrice > 0n && (
              <span className={styles.manaPrice} title={`${formatMana(manaPrice, { group: true })} MANA`}>
                <GeneralPolygonMana size={16} aria-hidden="true" />≈ {formatManaPrice(manaPrice)} MANA
              </span>
            )}
          </span>
        </div>
        <span className={styles.tags}>
          {/* Two words 8px apart, as the design's tag; the space between them keeps them two words when read. */}
          <span className={styles.rarity}>
            <span>{tag ?? rarity}</span>
            {stock != null && (
              <>
                {' '}
                <span>{stock}</span>
              </>
            )}
          </span>
          {discount != null && <ShopDiscountBadge label={discount} size="lg" />}
        </span>
        {creator != null && (
          <span className={styles.creator}>
            {creator.picture ? <img className={styles.face} src={creator.picture} alt="" /> : <span className={styles.face} aria-hidden="true" />}
            <span className={styles.by}>
              {/* The creator's name colour is the HUD's per-user one, known only at run time. */}
              By <span className={styles.creatorName} style={{ '--creator-color': creator.color } as React.CSSProperties}>{creator.name}</span>
            </span>
          </span>
        )}
        <hr className={styles.rule} />
        {description != null && description !== '' && (
          <div className={styles.section}>
            <span className={styles.label}>Description</span>
            <p className={styles.description}>{description}</p>
          </div>
        )}
        {hides.length > 0 && (
          <div className={`${styles.section} ${styles.hidesSection}`}>
            <span className={styles.label}>
              <MaskIcon src={hiddenIcon} size={20} />
              Hides
            </span>
            <div className={styles.hides}>
              {hides.map((h) => (
                <span key={h.key} className={styles.hide}>
                  {h.icon}
                  {h.label}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className={styles.actions}>
        {buyableInWorld(price) ? (
          <>
            <button type="button" className={styles.cart} disabled={onAddToCart == null} onClick={onAddToCart}>
              <MaskIcon src={cartIcon} size={24} />
              Add to cart
            </button>
            <button type="button" className={styles.buy} disabled={onBuy == null} onClick={onBuy && ((e) => onBuy(pressedWith(e)))}>
              Buy item
            </button>
          </>
        ) : (
          onOpenOnWeb != null && (
            <button type="button" className={styles.resale} onClick={onOpenOnWeb}>
              Buy resale
              <MaskIcon src={externalIcon} size={18} />
            </button>
          )
        )}
      </div>
    </aside>
  )
}
