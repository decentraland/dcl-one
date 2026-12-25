import { Button, PaymentOption } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { CurrencyAmount } from '../../CurrencyAmount'
import { openExternal } from '@/data/lib/creators/navigation'
import type { PaymentMethod } from '@/data/lib/creators/publishCollection'
import styles from './PaymentMethodCard.module.css'

type Props = {
  method: PaymentMethod
  price: string
  balance: string
  /** Extra line under the price (e.g. the MANA-per-credit rate). */
  note?: string
  hasEnough: boolean
  /** Where to get more; without it (nor `onGetMore`) the card offers no way to get more. */
  getMoreUrl?: string
  /** Buys the currency without leaving the wizard; the external link is the fallback when absent. */
  onGetMore?: () => void
  selected: boolean
  /** With several cards the buy button reads just "Buy"; alone it names the currency. */
  compactBuy: boolean
  disabled: boolean
  onSelect: () => void
}

export function PaymentMethodCard({
  method,
  price,
  balance,
  note,
  hasEnough,
  getMoreUrl,
  onGetMore,
  selected,
  compactBuy,
  disabled,
  onSelect
}: Props) {
  const { t } = useTranslation()
  // An auto-selected lone method with no balance must not look chosen.
  const isSelected = selected && hasEnough
  const buy = {
    size: 'sm',
    viewport: 'responsive',
    className: styles.buy,
    disabled,
    'data-testid': `payment-method-${method}-buy`,
    children: (
      <CurrencyAmount currency={method}>
        {t(
          compactBuy
            ? 'publish_collection_modal.payment_step.buy'
            : `publish_collection_modal.payment_step.buy_${method}`
        )}
      </CurrencyAmount>
    )
  } as const

  return (
    <div className={styles.method} data-testid={`payment-method-${method}`} data-selected={isSelected || undefined}>
      <PaymentOption
        name="payment-method"
        value={method}
        currency={method}
        network="polygon"
        label={t(`publish_collection_modal.payment_step.${method}`)}
        balanceLabel={t(`publish_collection_modal.payment_step.${method}_balance`)}
        balance={<span data-testid={`payment-method-${method}-balance`}>{balance}</span>}
        price={<span data-testid={`payment-method-${method}-price`}>{price}</span>}
        rate={note}
        checked={isSelected}
        disabled={disabled || !hasEnough}
        testId={`payment-method-${method}-input`}
        onSelect={onSelect}
      />
      {!hasEnough &&
        (onGetMore ? (
          <Button {...buy} onClick={onGetMore} />
        ) : (
          getMoreUrl && (
            <Button
              {...buy}
              href={getMoreUrl}
              onClick={event => {
                event.preventDefault()
                openExternal(getMoreUrl)
              }}
            />
          )
        ))}
    </div>
  )
}
