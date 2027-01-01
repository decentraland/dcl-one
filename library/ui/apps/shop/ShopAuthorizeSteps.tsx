// The two steps of an action whose permission is still missing, as the design system's Web file draws an offer's (Offers ·
// DCL-ONE): Authorize, then the action itself (Sign, Buy, Accept). Each says what it does and what the permission covers,
// or, while it is under way, what the wallet waits for. It goes in the dialog that asks for the action, on the web modal
// with its title bar, over that dialog's one button. The caller owns the permission, the action and when one step follows
// the other: a press of its own for each, or one press for both.

import { useEffect, useRef, type ReactNode } from 'react'

import { Alert } from '../../components/Alert/Alert'
import { Stepper } from '../../components/Stepper/Stepper'
import styles from './ShopAuthorizeSteps.module.css'
import { ShopContractLink } from './ShopContractLink'
import { ShopManaText } from './ShopManaText'

type PermissionOn = {
  /** The contract that is authorized, by name, with a link to its address. */
  contract: { name: string; href?: string }
  /** The network it is on, such as "Polygon". */
  chain: string
  /** Authorizing has a network fee, as it has on Ethereum. */
  networkFee?: boolean
}

/**
 * What Authorize allows. `mana`: up to an exact amount of the account's MANA, for an offer or a purchase, or as much as each
 * later purchase takes, until the account turns it off (`purchases`). `collection`:
 * moving every item of one collection as it is sold, until the account turns it off. `rentals`: the same of its LAND, as
 * somebody rents it. Amounts are whole MANA to show, such as "180".
 */
export type ShopPermission =
  | (PermissionOn & { of: 'mana'; /** Whose mark the amounts take. */ network: 'ethereum' | 'polygon'; total: string } & (
        | {
            for: 'offer'
            /** An offer's permission covers every open offer: this one's part of the total and the others'. */
            parts?: { offer: string; others: string }
          }
        | { for: 'purchase' }
        | {
            /** `total` is what the purchase under way takes. */
            for: 'purchases'
            /** Which one it is, when that purchase needs several contracts authorized. */
            count?: { number: number; total: number }
          }
      ))
  | (PermissionOn & {
      of: 'collection'
      /** LAND and NAMEs have no collection their owner knows of: they are named instead. */
      sells?: 'parcel' | 'estate' | 'name'
      /** The item being sold, by name, when no screen before this one shows it. */
      item?: ReactNode
    })
  | (PermissionOn & { of: 'rentals'; rents: 'parcel' | 'estate' })

export type ShopAuthorizeStepsProps = {
  /** The steps, for a screen reader: "Your offer's steps". */
  label: string
  /** The second step in a word: "Sign", "Buy". */
  action: string
  /** Where the account changes what it authorized; null while it has no way to. */
  settingsHref: string | null
  /** The step is under way: what the wallet waits for, or what is being done. */
  busy?: ReactNode
  /** The step's failure, under everything else. */
  status?: ReactNode
} & (
  /** `plain`: what it covers goes as text, beside a warning that has the screen's one box. */
  | { at: 'authorize'; permission: ShopPermission; plain?: boolean }
  | {
      at: 'action'
      /** What the step does: "Sign your offer". */
      title: string
      /** The permission given and what is left to confirm. */
      lead: ReactNode
      /** What the permission outlives when the step isn't done: "sign this offer". */
      unless: string
    }
)

const MANA_USE = {
  offer: { use: 'when a seller accepts your offer', only: 'Only what this offer needs' },
  purchase: { use: 'for this purchase', only: 'Only what this purchase needs' },
  purchases: { use: 'when you buy', only: 'Only the first time for this contract' }
} as const

/** What a sale's or a rental's permission covers: all of it, one of it, and what it is given for the first time. */
const SOLD = {
  collection: { all: 'items of this collection', one: 'item of this collection', first: 'this collection' },
  parcel: { all: 'parcels', one: 'parcel', first: 'your parcels' },
  estate: { all: 'Estates', one: 'Estate', first: 'your Estates' },
  name: { all: 'NAMEs', one: 'NAME', first: 'your NAMEs' }
} as const

/** What Authorize does: its title, the line under it, and what it covers. */
function says(permission: ShopPermission) {
  const contract = <ShopContractLink {...permission.contract} />
  if (permission.of === 'collection')
    return {
      title: 'Authorize the sale',
      lead: (
        <>
          First, authorize the {contract} on {permission.chain} to transfer your {SOLD[permission.sells ?? 'collection'].all} when you sell them.
          {permission.networkFee ? <> {permission.item ? <>{permission.item} isn&apos;t</> : 'Nothing is'} sold yet: you only pay the network fee.</> : null}
        </>
      ),
      parts: undefined,
      only: `Only the first time for ${SOLD[permission.sells ?? 'collection'].first}`
    }
  if (permission.of === 'rentals')
    return {
      title: 'Authorize the rental',
      lead: (
        <>
          First, authorize the {contract} on {permission.chain} to transfer your {SOLD[permission.rents].all} when you rent them out.
          {permission.networkFee ? ' Nothing is rented yet: you only pay the network fee.' : null}
        </>
      ),
      parts: undefined,
      only: `Only the first time for ${SOLD[permission.rents].first}`
    }
  const { use, only } = MANA_USE[permission.for]
  const parts = permission.for === 'offer' ? permission.parts : undefined
  const count = permission.for === 'purchases' ? permission.count : undefined
  return {
    title: count && count.total > 1 ? `Authorize MANA (${count.number} of ${count.total})` : 'Authorize MANA',
    lead: (
      <>
        First, authorize the {contract} on {permission.chain} to use your MANA {use}.{' '}
        No MANA is charged now{permission.networkFee ? ': you only pay the network fee' : null}.
      </>
    ),
    parts,
    only: parts ? 'Only what your offers need' : only
  }
}

/** What it lets others take besides what it is asked for. */
function reopens(permission: Extract<ShopPermission, { of: 'collection' | 'rentals' }>) {
  if (permission.of === 'rentals') return `Any other ${SOLD[permission.rents].one} rental listings you still have can be rented again at their prices.`
  return permission.sells
    ? `Any other ${SOLD[permission.sells].one} listings you still have can be bought again at their prices.`
    : 'Any other listings you still have in this collection can be bought again at their prices.'
}

/** What the permission covers, in its box or as text alone. */
function Covers({ plain, title, children }: { plain?: boolean; title?: string; children: ReactNode }) {
  return plain ? (
    <p className={styles.lead}>
      {title}. {children}
    </p>
  ) : (
    <Alert tone="info" title={title}>
      {children}
    </Alert>
  )
}

export function ShopAuthorizeSteps(props: ShopAuthorizeStepsProps) {
  const { at, action, busy } = props
  const ref = useRef<HTMLDivElement>(null)
  const waiting = busy != null
  // Each step takes the focus from the button that brought it, and from its own while it is off.
  useEffect(() => ref.current?.focus(), [at, waiting])
  const steps = ['Authorize', action]
  const number = at === 'authorize' ? 1 : 2
  const { title, lead, only, parts } = props.at === 'authorize' ? says(props.permission) : { ...props, only: undefined, parts: undefined }
  const settings = props.settingsHref !== null && (
    <a
      className={styles.settings}
      href={props.settingsHref}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Settings (opens in a new tab)"
    >
      Settings
    </a>
  )
  const kept = "You can't turn it off from the Shop yet."
  const change = settings ? <>You can change it anytime in {settings}.</> : kept
  return (
    <div ref={ref} className={styles.root} tabIndex={-1} role="group" aria-label={title}>
      <Stepper steps={steps} current={number} label={props.label} summary={`Step ${number} of 2 · ${steps[number - 1]}`} />
      <div className={styles.says}>
        <h3 className={styles.title}>{title}</h3>
        <p className={styles.lead}>{lead}</p>
      </div>
      {waiting ? (
        <Alert tone="info">{busy}</Alert>
      ) : props.at === 'action' ? (
        <Alert tone="success">
          It stays authorized even if you don&apos;t {props.unless}. {change}
        </Alert>
      ) : props.permission.of !== 'mana' ? (
        <Covers plain={props.plain} title={only}>
          It covers every {SOLD[props.permission.of === 'rentals' ? props.permission.rents : (props.permission.sells ?? 'collection')].one} in your account,{' '}
          {settings ? <>until you turn it off in {settings}.</> : <>now and later. {kept}</>}{' '}
          {reopens(props.permission)}
        </Covers>
      ) : props.permission.for === 'purchases' ? (
        <Covers plain={props.plain} title={only}>
          This purchase takes <ShopManaText network={props.permission.network} amount={props.permission.total} />. It stays authorized for later purchases too
          {settings ? <>, until you turn it off in {settings}.</> : <>. {kept}</>}
        </Covers>
      ) : (
        <Covers plain={props.plain} title={only}>
          Up to <ShopManaText network={props.permission.network} amount={props.permission.total} />
          {parts ? (
            <>
              : <ShopManaText network={props.permission.network} amount={parts.offer} unit="hidden" /> for this offer and{' '}
              <ShopManaText network={props.permission.network} amount={parts.others} unit="hidden" /> for your other open offers.
            </>
          ) : (
            '.'
          )}{' '}
          {change}
        </Covers>
      )}
      {props.status}
    </div>
  )
}
