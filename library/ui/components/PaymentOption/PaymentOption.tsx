import { useId } from 'react'
import type { ReactNode } from 'react'
import { GeneralMana, GeneralPolygonMana } from '../../foundations/icons/general'
import { ShopCredits } from '../../foundations/icons/shop'
import creditsCoin from '../../assets/credits-coin.svg'
import { CheckboxControl } from '../Checkbox/Checkbox'
import { CurrencyTip } from '../CurrencyTip/CurrencyTip'
import type { ManaNetwork } from '../ManaAmount/ManaAmount'
import { RadioControl } from '../Radio/Radio'
import styles from './PaymentOption.module.css'

export type PaymentOptionCurrency = 'credits' | 'mana'

/** One of a single choice of rows (the default): a radio of the group `name`. */
type PaymentOptionRadio = {
  multiple?: false
  /** The radio group's name, shared by every option of one choice. */
  name: string
  value: string
  checked: boolean
  /** Called with the option's value when the buyer picks it. */
  onSelect: (value: string) => void
  onCheckedChange?: never
}

/**
 * Not in Figma: one of rows the buyer can tick together, such as Credits and MANA paying one price between them. A
 * checkbox: each row is its own stop in the Tab order and the arrows move nothing. The row only reports the buyer's
 * intent; the caller decides what the ticks pay.
 */
type PaymentOptionCheckbox = {
  multiple: true
  checked: boolean
  /** Called with the row's next state when the buyer ticks or clears it. Never called while `disabled`. */
  onCheckedChange: (checked: boolean) => void
  name?: never
  value?: never
  onSelect?: never
}

export type PaymentOptionProps = (PaymentOptionRadio | PaymentOptionCheckbox) & {
  /**
   * The balance can't pay, and `unavailableText` says why. A radio can't be picked or reached; a checkbox (`multiple`)
   * stays in the Tab order with its reason, and a press or Space does not tick it.
   */
  disabled?: boolean
  /** Picks the icons: the full-colour Credits coin and mark, or the MANA mark. */
  currency: PaymentOptionCurrency
  /** The MANA's network, for its marks and their tips: Ethereum's (the default) or Polygon's. */
  network?: ManaNetwork
  /** The control's test id. */
  testId?: string
  /** The option's name, such as "Credits" or "Ethereum MANA". It names the radio. */
  label: ReactNode
  /** The words before the balance, such as "Credits Balance:". */
  balanceLabel: ReactNode
  /** The balance's figure. Read with its currency's name. */
  balance: ReactNode
  /** The price's figure in this currency. Read with its currency's name. */
  price: ReactNode
  /** The line under the price (under the balance on a phone), such as "1 Credit = 10 MANA" (Figma `show-rate`). */
  rate?: ReactNode
  /** Under the balance while `disabled`, such as "Not enough Credits". */
  unavailableText?: ReactNode
}

const UNIT: Record<PaymentOptionCurrency, string> = { credits: 'Credits', mana: 'MANA' }

// Each mark names its currency on hover under CurrencyTips; a MANA mark is its network's.
function Mark({
  currency,
  network,
  size,
  className
}: {
  currency: PaymentOptionCurrency
  network: ManaNetwork
  size: number
  className?: string
}) {
  const Mana = network === 'polygon' ? GeneralPolygonMana : GeneralMana
  return (
    <CurrencyTip currency={currency === 'credits' ? 'credits' : { network }}>
      {(ref) =>
        currency === 'credits' ? (
          <ShopCredits ref={ref} size={size} aria-hidden="true" className={className} />
        ) : (
          <Mana ref={ref} size={size} aria-hidden="true" className={className} data-network={network} />
        )
      }
    </CurrencyTip>
  )
}

/**
 * One way to pay in a checkout (Figma `payment-option`), as a radio: a single choice of rows, so one stop in the Tab
 * order, the arrow keys move the choice and a disabled row is skipped. The whole row picks it. It wears the design's
 * checkbox look (`RadioControl look="check"`). With `multiple` it is a checkbox in the same look instead.
 */
export function PaymentOption(props: PaymentOptionProps) {
  const {
    checked,
    disabled = false,
    currency,
    network = 'ethereum',
    label,
    balanceLabel,
    balance,
    price,
    rate,
    unavailableText,
    testId
  } = props
  const id = useId()
  const unit = UNIT[currency]
  const unavailable = disabled && unavailableText != null
  const describedBy = [`${id}-balance`, `${id}-price`, rate != null ? `${id}-rate` : null, unavailable ? `${id}-unavailable` : null]
    .filter(Boolean)
    .join(' ')
  return (
    <label className={styles.root} data-checked={checked || undefined} data-disabled={disabled || undefined}>
      {props.multiple ? (
        <CheckboxControl
          className={styles.control}
          variant="filled"
          checked={checked}
          // Not natively disabled: a row that can't pay stays reachable with its reason, and refuses the press.
          aria-disabled={disabled || undefined}
          onCheckedChange={(next) => {
            if (!disabled) props.onCheckedChange(next)
          }}
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          data-testid={testId}
        />
      ) : (
        <RadioControl
          className={styles.control}
          look="check"
          variant="filled"
          name={props.name}
          value={props.value}
          checked={checked}
          disabled={disabled}
          onChange={() => props.onSelect(props.value)}
          aria-labelledby={`${id}-label`}
          aria-describedby={describedBy}
          data-testid={testId}
        />
      )}
      {currency === 'credits' ? (
        <CurrencyTip currency="credits">
          {(ref) => (
            <img ref={ref} className={styles.currency} src={creditsCoin} alt="" aria-hidden="true" width={32} height={32} />
          )}
        </CurrencyTip>
      ) : (
        <Mark currency="mana" network={network} size={32} className={styles.currency} />
      )}
      <span className={styles.info}>
        <span id={`${id}-label`} className={styles.label}>
          {label}
        </span>
        {/* The spaces between the parts are for the read text: a flex line doesn't draw them. */}
        <span id={`${id}-balance`} className={styles.balance}>
          {balanceLabel}{' '}
          <Mark currency={currency} network={network} size={12} />{' '}
          <span>
            {balance}
            <span className={styles.unit}> {unit}</span>
          </span>
        </span>
        {/* A phone draws the rate under the balance; the desktop one under the price is the one read. */}
        {rate != null ? (
          <span className={`${styles.rate} ${styles.rateUnderBalance}`} aria-hidden="true">
            {rate}
          </span>
        ) : null}
        {unavailable ? (
          <span id={`${id}-unavailable`} className={styles.unavailable}>
            {unavailableText}
          </span>
        ) : null}
      </span>
      <span className={styles.price}>
        <span id={`${id}-price`} className={styles.amount}>
          <Mark currency={currency} network={network} size={20} />
          <span>
            {price}
            <span className={styles.unit}> {unit}</span>
          </span>
        </span>
        {rate != null ? (
          <span id={`${id}-rate`} className={`${styles.rate} ${styles.rateUnderPrice}`}>
            {rate}
          </span>
        ) : null}
      </span>
    </label>
  )
}
