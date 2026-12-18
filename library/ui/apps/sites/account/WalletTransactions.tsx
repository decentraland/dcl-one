import { useId } from 'react'
import { Button } from '../../../components/Button/Button'
import { ManaAmount } from '../../../components/ManaAmount/ManaAmount'
import { Skeleton } from '../../../components/Skeleton/Skeleton'
import { Tag } from '../../../components/Tag/Tag'
import { GeneralRightArrow, GeneralUpload, MenusDownload } from '../../../foundations/icons'
import { linkHref, secureRel } from '../../../link.helpers'
import type { WalletNetworkDisplay } from './WalletsPanel'
import styles from './WalletTransactions.module.css'

export type WalletTransferRow = {
  id: string
  hash: string
  href: string | null
  direction: 'sent' | 'received'
  counterparty: string
  counterpartyHref: string | null
  amount: string
  at: number
}

type TransactionsProps = {
  display: WalletNetworkDisplay
  open: boolean
  onToggle: () => void
  rows?: readonly WalletTransferRow[]
  error?: string
  fetching: boolean
  onRetry: () => void
  more?: { pending: boolean; failed: boolean; onLoad: () => void }
}

// Figma writes the year in full (6/15/2026, 12:57:09 PM), which the `short` date style does not.
const WHEN = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit'
})

function TransferRow({
  transfer,
  display: { network, accent }
}: {
  transfer: WalletTransferRow
  display: WalletNetworkDisplay
}) {
  const sent = transfer.direction === 'sent'
  const Direction = sent ? GeneralUpload : MenusDownload
  const href = linkHref(transfer.href)
  const counterpartyHref = linkHref(transfer.counterpartyHref)
  const counterparty = `${sent ? 'To' : 'From'} ${transfer.counterparty}`
  const kind = sent ? 'Sent' : 'Received'

  return (
    <li className={styles.row}>
      <span className={styles.kind} title={counterparty}>
        <Direction size={20} aria-hidden="true" />
        {counterpartyHref ? (
          <a
            className={styles.counterparty}
            href={counterpartyHref}
            target="_blank"
            rel={secureRel('_blank', undefined)}
          >
            {kind}
            <span className={styles.srOnly}>, {counterparty}</span>
          </a>
        ) : (
          <>
            {kind}
            <span className={styles.srOnly}>, {counterparty}</span>
          </>
        )}
      </span>
      <time className={styles.time} dateTime={new Date(transfer.at).toISOString()}>
        {WHEN.format(transfer.at)}
      </time>
      {href ? (
        <a
          className={styles.hash}
          href={href}
          target="_blank"
          rel={secureRel('_blank', undefined)}
          title={transfer.hash}
        >
          {transfer.hash}
        </a>
      ) : (
        <span className={styles.hash} title={transfer.hash}>
          {transfer.hash}
        </span>
      )}
      <Tag className={styles.status} variant="label" emphasis="secondary">
        Confirmed
      </Tag>
      <ManaAmount
        className={styles.amount}
        amount={transfer.amount}
        network={network}
        iconClassName={accent ? styles.manaAccent : undefined}
      />
    </li>
  )
}

export function WalletTransactions({
  display,
  open,
  onToggle,
  rows,
  error,
  fetching,
  onRetry,
  more
}: TransactionsProps) {
  const panelId = useId()
  const name = `Transactions, ${display.label}`
  const loading = open && rows === undefined && error === undefined

  return (
    <div className={styles.root}>
      <button
        className={styles.toggle}
        type="button"
        aria-label={name}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
      >
        <GeneralRightArrow className={styles.chevron} size={20} aria-hidden="true" />
        Transactions
      </button>
      <div id={panelId} className={styles.panel} hidden={!open}>
        <div className={error ? styles.unavailable : styles.srOnly}>
          <p className={styles.note} role="status">
            {error ?? (loading ? 'Loading transactions…' : null)}
          </p>
          {error ? (
            <Button
              variant="secondary"
              size="sm"
              loading={fetching}
              aria-label={`Try again, ${display.label} transactions`}
              onClick={onRetry}
            >
              Try again
            </Button>
          ) : null}
        </div>
        {!open ? null : rows ? (
          rows.length === 0 ? (
            <p className={styles.note}>No transactions yet.</p>
          ) : (
            <>
              <div className={styles.header} aria-hidden="true">
                <span>Type</span>
                <span>Date</span>
                <span>Transaction</span>
                <span>Status</span>
                <span className={styles.headerEnd}>Amount</span>
              </div>
              <ul className={styles.list} aria-label={name}>
                {rows.map((transfer) => (
                  <TransferRow key={transfer.id} transfer={transfer} display={display} />
                ))}
              </ul>
              {more?.failed ? (
                <p className={styles.error} role="alert">
                  We couldn&apos;t load more transactions. Please try again.
                </p>
              ) : null}
              {more ? (
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={more.pending}
                    onClick={more.onLoad}
                  >
                    Load more
                  </Button>
                </div>
              ) : null}
            </>
          )
        ) : loading ? (
          <div className={styles.loading} aria-hidden="true">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} tone="neutral" className={styles.skeleton} />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
