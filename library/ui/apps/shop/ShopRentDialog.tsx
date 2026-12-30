// The rent of a LAND or an Estate, as the design system's Web file draws it (Rent LAND · DCL-ONE): the web modal with its
// title bar and the tenant's MANA balance, then a stepper over four steps (Select dates, Review, Confirm, Rent), each with
// its heading, a line saying what it asks, the LAND as a cart-item and, at the bottom, the way back beside the step's main
// action. Confirm asks for the total typed again. A rent whose MANA has to be approved first shows that approval on its way,
// then confirmed, in a Pay with MANA box, before Rent. Then "LAND rented!" with the success illustration, or "This LAND
// can't be rented" with the alert one. Not in the design: what a step waits for while it is under way, a notice on a step
// (such as why the rent was refused, or what an email account needs to pay), Change beside the operator and an email
// account's network fee. The caller owns the rent, its reads and its writes; this only draws them.

import { useEffect, useId, useLayoutEffect, useRef, type MouseEventHandler, type ReactNode } from 'react'

import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CartItem } from '../../components/CartItem/CartItem'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { ManaAmount } from '../../components/ManaAmount/ManaAmount'
import { Modal } from '../../components/Modal/Modal'
import { ProfilePic } from '../../components/ProfilePic/ProfilePic'
import { RadioLabel } from '../../components/RadioLabel/RadioLabel'
import { Spinner } from '../../components/Spinner/Spinner'
import { Stepper } from '../../components/Stepper/Stepper'
import { GeneralCheck, GeneralExternalLink, GeneralMapPin, GeneralRightArrow } from '../../foundations/icons/general'
import illustrationAlert from './assets/modal/illustration-alert.png'
import illustrationSuccess from './assets/modal/illustration-success.png'
import { ShopManaMark } from './ShopManaMark'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopRentDialog.module.css'

export type ShopRentItem = {
  name: string
  /** What it is, as the title and the outcomes name it. */
  kind: 'LAND' | 'Estate'
  image?: string | null
  /** Its owner, beside a 20px picture. */
  owner?: { name: string; picture?: string }
  /** In the owner's place when there is none to show, such as "Estate · 3 parcels". */
  detail?: string
}

/** A period the listing offers: its days, and its whole price in MANA to show, such as "14". */
export type ShopRentPeriod = { days: number; total: string }

/** The rent as Review, Confirm and Rent list it. */
export type ShopRentDetails = {
  /** How long, and until when, such as "7 days · until Dec 31". */
  period: string
  /** The whole price in MANA to show, such as "14". */
  total: string
  /** Who will build on it, such as "You · 0x8f3c…2a1c". */
  operator: string
  /** Review only: another operator can be chosen, with Change beside it. */
  onChangeOperator?: () => void
  /** An email account's network fee, such as "About 0.0021 ETH (≈ $7.15, up to 0.0064 ETH)". */
  fee?: ReactNode
}

type Back = {
  onBack: () => void
}

export type ShopRentStep =
  | {
      /** The periods the listing offers, one to pick. */
      kind: 'periods'
      periods: readonly ShopRentPeriod[]
      picked: number | null
      onPick: (index: number) => void
      canContinue: boolean
      onContinue: () => void
    }
  | ({
      /** The rent to check. */
      kind: 'review'
      details: ShopRentDetails
      /** Leaves out what an operator is, while the notice says something the tenant has to act on. */
      hideOperatorNote?: boolean
      canContinue: boolean
      onContinue: () => void
    } & Back)
  | ({
      /** The total, typed again. */
      kind: 'confirm'
      details: ShopRentDetails
      typed: string
      /** What is typed, and "" when Confirm opens or stops waiting: the total is typed for each press of Continue. */
      onTyped: (value: string) => void
      typedError?: string
      /** What Continue sends by itself, for an account no wallet asks: the line under Confirm says it. */
      sends?: 'approval-and-rent' | 'rent'
      canContinue: boolean
      onContinue: () => void
      /** What it waits for while Continue is under way, such as "Approve MANA for the Rentals contract in your wallet." */
      busy?: string
    } & Back)
  | ({
      /** The MANA approval the rent needs first, on its way (`confirmed` false) or confirmed. On its way, Back is off: another
       * one could be sent behind it. The dialog can still be closed. */
      kind: 'approval'
      /** The whole price in MANA to show. */
      total: string
      /** The account's MANA on Ethereum to show; left out while it can't be told. */
      balance?: string
      confirmed: boolean
      /** What is on its way only clears an earlier approval: the one for this rental is still to come. */
      clearing?: boolean
      /** The approval's transaction, which View transaction opens. */
      txHref?: string
      /** Said after it while it confirms, such as what to do if the wallet cancelled it. */
      hint?: string
      /** The rent goes on by itself once it confirms: Back is off and the dialog can't be closed meanwhile. */
      locked?: boolean
      onContinue: () => void
    } & Back)
  | ({
      /** The rent itself. */
      kind: 'rent'
      details: ShopRentDetails
      days: number
      /** What it waits for while Rent is under way, such as "Confirm the rental in your wallet." */
      busy?: string
      /** The rental was sent and goes on whatever the dialog does: Back and Rent are off, and it can still be closed. */
      sent?: boolean
      canRent: boolean
      onRent: () => void
    } & Back)
  | {
      /** It is rented, until `until`, such as "Dec 31, 2026". */
      kind: 'rented'
      until: string
      /** The rental's transaction, which View transaction opens. */
      txHref?: string
      myLand: { href: string; onClick?: MouseEventHandler<HTMLAnchorElement> }
      onDone: () => void
    }
  | {
      /** It can't be rented, for `reason`. */
      kind: 'cant'
      reason: string
    }

export type ShopRentDialogProps = {
  item: ShopRentItem
  step: ShopRentStep
  /** The amount after "MANA balance:" under the title; left out while it can't be told. */
  balance?: ReactNode
  /** The amount after "ETH balance:", beside the MANA balance, for an account that pays the network fee itself; left out
   * while it can't be told. */
  ethBalance?: ReactNode
  /** Above the step's actions, such as why the rent was refused or what an email account needs to pay. */
  notice?: ReactNode
  onClose: () => void
}

const STEPS = ['Select dates', 'Review', 'Confirm', 'Rent'] as const
const AT = { periods: 1, review: 2, confirm: 3, approval: 3, rent: 4 } as const

function Lead({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.intro}>
      <h2 className={styles.heading}>{title}</h2>
      <p className={styles.lead}>{children}</p>
    </div>
  )
}

function Land({ item }: { item: ShopRentItem }) {
  return (
    <CartItem
      className={styles.land}
      art={<ItemThumb image={item.image} className={styles.thumb} categoryIcon={<GeneralMapPin size={16} aria-hidden="true" />} />}
      title={item.name}
      creator={
        item.owner
          ? { name: item.owner.name, avatar: <ProfilePic name={item.owner.name} src={item.owner.picture} alt="" size={20} /> }
          : item.detail
            ? { name: item.detail }
            : undefined
      }
      price={null}
    />
  )
}

function Mana({ amount }: { amount: string }) {
  return (
    <span className={dialog.figure}>
      <ManaAmount amount={amount} network="ethereum" iconSize={16} />
    </span>
  )
}

function Details({ details }: { details: ShopRentDetails }) {
  return (
    <dl className={dialog.box} data-testid="rent-details">
      <div className={dialog.row}>
        <dt className={dialog.rowLabel}>Period</dt>
        <dd className={styles.value}>{details.period}</dd>
      </div>
      <div className={dialog.row}>
        <dt className={dialog.rowLabel}>Total</dt>
        <dd className={dialog.rowValue}>
          <Mana amount={details.total} />
        </dd>
      </div>
      <div className={dialog.row}>
        <dt className={dialog.rowLabel}>Operator</dt>
        <dd className={styles.value}>
          {details.operator}
          {details.onChangeOperator ? (
            <>
              {' '}
              <Button variant="inline" onClick={details.onChangeOperator}>
                Change
              </Button>
            </>
          ) : null}
        </dd>
      </div>
      {details.fee ? (
        <div className={dialog.row}>
          <dt className={dialog.rowLabel}>Network fee</dt>
          <dd className={styles.value}>{details.fee}</dd>
        </div>
      ) : null}
    </dl>
  )
}

/** What a step waits for while it is under way. */
function Busy({ text }: { text: string }) {
  return (
    <Alert tone="info" role="status" icon={<Spinner variant="light" size={20} aria-hidden />}>
      {text}
    </Alert>
  )
}

/**
 * The rent dialog: the four steps under the stepper while the tenant rents, `rented` once it went through, `cant` when it
 * can't be rented.
 */
export function ShopRentDialog({ item, step, balance, ethBalance, notice, onClose }: ShopRentDialogProps) {
  const formId = useId()
  const content = useRef<HTMLDivElement>(null)
  // Each step takes the focus from the button that brought it, and from its own while it is off. The first one leaves it
  // where the dialog opened it.
  const now = `${step.kind}${'busy' in step && step.busy !== undefined ? ' busy' : ''}`
  const shown = useRef(now)
  useEffect(() => {
    if (shown.current === now) return
    shown.current = now
    content.current?.focus()
  }, [now])
  // As Confirm opens or stops waiting, never while it is typed. Before the paint, so the second click of a double click on
  // Review's Continue finds Confirm's off.
  useLayoutEffect(() => {
    if (step.kind === 'confirm' && now === 'confirm' && step.typed !== '') step.onTyped('')
  }, [now])
  const subject = item.kind === 'Estate' ? 'Estate' : 'LAND'
  if (step.kind === 'rented')
    return (
      <Modal
        layout="titled"
        title={`${subject} rented!`}
        onClose={onClose}
        actionsLayout="stack-on-phone"
        actions={[
          <Button key="mine" size="lg" viewport="responsive" variant="secondaryLight" href={step.myLand.href} onClick={step.myLand.onClick}>
            Go to My LAND
          </Button>,
          <Button key="done" size="lg" viewport="responsive" onClick={step.onDone}>
            Done
          </Button>
        ]}
      >
        <div ref={content} tabIndex={-1} className={styles.outcome} role="status">
          <img className={styles.illustration} src={illustrationSuccess} alt="" width={64} height={64} />
          <p className={styles.text}>
            {item.name} is yours to build on until {step.until}.
          </p>
          {step.txHref ? (
            <a className={styles.link} href={step.txHref} target="_blank" rel="noopener noreferrer">
              View transaction
            </a>
          ) : null}
        </div>
      </Modal>
    )
  if (step.kind === 'cant')
    return (
      <Modal
        layout="titled"
        title={`This ${subject} can’t be rented`}
        onClose={onClose}
        actions={
          <Button key="ok" size="lg" viewport="responsive" className={styles.wide} onClick={onClose}>
            Got it
          </Button>
        }
      >
        <div ref={content} tabIndex={-1} className={styles.outcome} role="alert">
          <img className={styles.illustration} src={illustrationAlert} alt="" width={64} height={64} />
          <p className={styles.text}>{step.reason}</p>
        </div>
      </Modal>
    )
  const busy = ((step.kind === 'confirm' || step.kind === 'rent') && step.busy !== undefined) || (step.kind === 'approval' && step.locked === true)
  const held = busy || (step.kind === 'rent' && step.sent === true) || (step.kind === 'approval' && !step.confirmed)
  const at = AT[step.kind]
  const back = (label: 'Back' | 'Cancel', onClick: () => void) => (
    <Button key="back" size="lg" viewport="responsive" variant="secondaryLight" disabled={held} onClick={onClick}>
      {label}
    </Button>
  )
  // Confirm's button is its own element: kept from Review's, the click that opens Confirm would submit its form too.
  const next = (label: string, props: { disabled?: boolean; loading?: boolean; onClick?: () => void; type?: 'submit'; form?: string }, icon = <GeneralRightArrow size={24} aria-hidden="true" />) => (
    <Button key={props.type ?? 'next'} size="lg" viewport="responsive" endIcon={icon} {...props}>
      {label}
    </Button>
  )
  let body: ReactNode
  let actions: ReactNode
  switch (step.kind) {
    case 'periods':
      body = (
        <>
          <Lead title="Select dates">
            Choose how long you want to rent {item.name}. You pay the whole period now.
          </Lead>
          <Land item={item} />
          <fieldset className={styles.periods}>
            <legend className={styles.srOnly}>Rental period</legend>
            {step.periods.map((period, index) => (
              <RadioLabel
                key={`${period.days}-${index}`}
                name="shop-rent-period"
                label={
                  <>
                    {period.days} {period.days === 1 ? 'day' : 'days'} · <ManaAmount amount={period.total} network="ethereum" iconSize={16} tip={false} className={styles.balance} />
                  </>
                }
                checked={step.picked === index}
                onChange={() => step.onPick(index)}
              />
            ))}
          </fieldset>
        </>
      )
      actions = [back('Cancel', onClose), next('Continue', { disabled: !step.canContinue, onClick: step.onContinue })]
      break
    case 'review':
      body = (
        <>
          <Lead title="Review">Check the details before you pay.</Lead>
          <Land item={item} />
          <Details details={step.details} />
          {step.hideOperatorNote ? null : (
            <Alert tone="info" role="note">
              The operator is who can build and publish scenes on the {subject}.
            </Alert>
          )}
        </>
      )
      actions = [back('Back', step.onBack), next('Continue', { disabled: !step.canContinue, onClick: step.onContinue })]
      break
    case 'confirm':
      body = (
        <>
          <Lead title="Confirm">
            {step.sends === undefined
              ? 'Type the total to confirm the price of your rental.'
              : `Type the total to confirm. We’ll ${step.sends === 'rent' ? '' : 'approve the MANA and '}pay the rent.`}
          </Lead>
          <Land item={item} />
          <Details details={step.details} />
          <form
            id={formId}
            className={styles.form}
            aria-label={`Confirm the total of your rental of ${item.name}`}
            onSubmit={(event) => {
              event.preventDefault()
              if (step.canContinue && !busy) step.onContinue()
            }}
          >
            <InputWebCreatorTools
              label={`Enter ${step.details.total} to confirm`}
              inputMode="decimal"
              value={step.typed}
              placeholder={step.details.total}
              leadingIcon={<ShopManaMark network="ethereum" size={20} className={styles.mark} tip={false} />}
              error={step.typedError}
              disabled={busy}
              onChange={(event) => step.onTyped(event.target.value)}
            />
          </form>
          {step.busy !== undefined ? <Busy text={step.busy} /> : null}
        </>
      )
      actions = [back('Back', step.onBack), next('Continue', { disabled: !step.canContinue || busy, loading: busy, type: 'submit', form: formId })]
      break
    case 'approval':
      body = (
        <>
          <Lead title="Confirm">{step.confirmed ? 'Your MANA is approved.' : step.clearing ? 'Clearing your earlier MANA approval.' : 'Approving the MANA for this rental.'}</Lead>
          <section className={styles.pay} aria-labelledby={`${formId}-pay`}>
            <h3 id={`${formId}-pay`} className={styles.payTitle}>
              Pay with MANA
            </h3>
            <dl className={styles.stats}>
              <div className={styles.stat}>
                <dt className={styles.statLabel}>Total</dt>
                <dd className={dialog.rowValue}>
                  <Mana amount={step.total} />
                </dd>
              </div>
              {step.balance !== undefined ? (
                <div className={styles.stat}>
                  <dt className={styles.statLabel}>Your balance on Ethereum</dt>
                  <dd className={dialog.rowValue}>
                    <Mana amount={step.balance} />
                  </dd>
                </div>
              ) : null}
            </dl>
            {step.confirmed ? (
              <Alert tone="success" role="status">
                Continue to pay the rent.
              </Alert>
            ) : (
              <Alert tone="info" role="status" icon={<Spinner variant="light" size={20} aria-hidden />}>
                {step.locked
                  ? 'Your MANA approval is still confirming. Your rental is sent as soon as it does.'
                  : step.clearing
                    ? 'Your earlier MANA approval is still being cleared. Once it is, you can approve the MANA for this rental here.'
                    : 'Your MANA approval is still confirming. Once it does, you can finish your rental here.'}
                {step.hint ? ` ${step.hint}` : null}
              </Alert>
            )}
            {step.txHref ? (
              <Button
                size="sm"
                variant="dark"
                className={styles.tx}
                href={step.txHref}
                target="_blank"
                rel="noopener noreferrer"
                endIcon={<GeneralExternalLink size={16} aria-hidden="true" />}
              >
                View transaction
              </Button>
            ) : null}
          </section>
        </>
      )
      actions = [back('Back', step.onBack), next('Continue', { disabled: !step.confirmed, onClick: step.onContinue })]
      break
    case 'rent':
      body = (
        <>
          <Lead title="Rent">
            {held ? 'Renting' : 'Your MANA is approved. Pay the rent to get'} {item.name} for {step.days} {step.days === 1 ? 'day' : 'days'}.
          </Lead>
          <Land item={item} />
          <Details details={step.details} />
          {step.busy !== undefined ? <Busy text={step.busy} /> : null}
        </>
      )
      actions = [
        back('Back', step.onBack),
        next('Rent', { disabled: !step.canRent || held, loading: busy, onClick: step.onRent }, <GeneralCheck size={24} aria-hidden="true" />)
      ]
      break
  }
  return (
    <Modal
      layout="titled"
      title={`Rent ${subject}`}
      subtitle={
        balance != null || ethBalance != null ? (
          <>
            {balance != null ? (
              <span>
                MANA balance: <span className={styles.balance}>{balance}</span>
                {ethBalance != null ? ' ·' : null}
              </span>
            ) : null}
            {balance != null && ethBalance != null ? ' ' : null}
            {ethBalance != null ? (
              <span>
                ETH balance: <span className={styles.balance}>{ethBalance}</span>
              </span>
            ) : null}
          </>
        ) : undefined
      }
      dismissible={!busy}
      closeButton={!busy}
      closeOnBackdrop={false}
      onClose={onClose}
      actions={actions}
    >
      <div ref={content} className={styles.body} data-step={step.kind} tabIndex={-1} role="group" aria-label={STEPS[at - 1]}>
        <Stepper steps={STEPS} current={at} label="Your rental's steps" summary={`Step ${at} of 4 · ${STEPS[at - 1]}`} />
        {body}
        {notice}
      </div>
    </Modal>
  )
}
