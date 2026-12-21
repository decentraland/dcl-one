import { useId, useState } from 'react';

import { Tooltip } from '@dcl/one-ui';

import Button from '/@/atoms/Button';
import { cx } from '/@/lib/cx';

import type { Cycle } from '/shared/types/creator-fund';

import { analytics, misc } from '#preload';
import { useDispatch, useSelector } from '#store';
import { actions } from '/@/modules/store/creatorFund';
import {
  payoutGroups,
  type CyclePayout,
  type PayoutGroup,
  type PayoutPlace,
  type PayoutRow,
  type PlacePayoutStatus,
} from '/@/modules/store/creatorFund/payouts';
import { formatCycleLabel } from '/@/modules/store/creatorFund/utils';
import { t } from '/@/modules/store/translation/utils';

import { CollapseIcon, ExpandIcon, MapPinIcon, TransactionIcon } from '../icons';

import { formatCount, formatUsdc, placeLocation, placeTitle } from './format';
import { EARN_TOOLTIP } from './parts';
import { useWorldSceneCounts } from './useWorldSceneCounts';
import leaderboard from './LeaderboardTab.module.css';
import parts from './parts.module.css';
import styles from './PayoutsTab.module.css';

const COLUMNS = ['cycle', 'status', 'places', 'amount', 'transaction'] as const;

function Usdc({ amount }: { amount: number | null }) {
  const locale = useSelector(state => state.translation.locale);
  return (
    <span
      className={styles.figure}
      role="cell"
    >
      {amount !== null &&
        t('earn.joined.payouts.table.usdc', { amount: formatUsdc(amount, locale) })}
    </span>
  );
}

/** A status that says why in a tooltip. */
function ExplainedPill({ status }: { status: 'not_eligible' | 'included' }) {
  const [pill, setPill] = useState<HTMLSpanElement | null>(null);
  return (
    <Tooltip
      {...EARN_TOOLTIP}
      content={t(`earn.joined.payouts.table.${status}_tooltip`)}
      anchor={pill}
    >
      <span
        ref={setPill}
        className={styles.statusPill}
        data-status={status}
        tabIndex={0}
      >
        {t(`earn.joined.payouts.table.${status}`)}
      </span>
    </Tooltip>
  );
}

function StatusPill({ status }: { status: PlacePayoutStatus }) {
  return (
    <span role="cell">
      {status === 'not_eligible' || status === 'included' ? (
        <ExplainedPill status={status} />
      ) : (
        <span
          className={styles.statusPill}
          data-status={status}
        >
          {t(`earn.joined.payouts.table.${status}`)}
        </span>
      )}
    </span>
  );
}

function TransactionLink({ url }: { url: string | null }) {
  return (
    <span
      className={styles.transactionCell}
      role="cell"
    >
      {url && (
        <button
          className={styles.transactionButton}
          type="button"
          aria-label={t('earn.joined.payouts.table.view_transaction')}
          onClick={() => {
            void analytics.track('Creator Fund Transaction Viewed', undefined);
            void misc.openExternal(url);
          }}
        >
          <TransactionIcon />
        </button>
      )}
    </span>
  );
}

function PlaceRow({
  id,
  entry: { place, status, amount_usdc },
  location,
  nested = false,
}: {
  id: string;
  entry: PayoutPlace;
  location: string;
  nested?: boolean;
}) {
  return (
    <div
      className={styles.placeRow}
      id={id}
      role="row"
    >
      <div
        className={cx(styles.placeSpan, nested && styles.nested)}
        role="cell"
      >
        <div className={leaderboard.placeCell}>
          <img
            className={leaderboard.thumbnail}
            src={place.image ?? undefined}
            alt=""
            width={89}
            height={50}
            loading="lazy"
          />
          <div className={leaderboard.placeText}>
            <span
              className={leaderboard.placeName}
              title={placeTitle(place)}
            >
              {placeTitle(place)}
            </span>
            <span className={leaderboard.placeWhere}>
              <MapPinIcon />
              <span
                className={leaderboard.placeWhereText}
                title={location}
              >
                {location}
              </span>
            </span>
          </div>
        </div>
      </div>
      <StatusPill status={status} />
      <span role="cell" />
      <Usdc amount={amount_usdc} />
      <span role="cell" />
    </div>
  );
}

/** A World of several scenes: its one reward, and its scenes behind a disclosure that starts closed. */
function WorldRows({ id, group }: { id: string; group: PayoutGroup }) {
  const locale = useSelector(state => state.translation.locale);
  const [open, setOpen] = useState(false);
  const name = group.places[0].place.world_name ?? '';
  const sceneIds = group.places.map((_, index) => `${id}-${index}`);
  return (
    <>
      <div
        className={styles.placeRow}
        id={id}
        role="row"
      >
        <span
          className={cx(styles.cycleCell, styles.placeSpan)}
          role="cell"
        >
          <button
            className={styles.disclosure}
            type="button"
            aria-expanded={open}
            aria-controls={open ? sceneIds.join(' ') : undefined}
            onClick={() => setOpen(current => !current)}
          >
            {open ? <CollapseIcon /> : <ExpandIcon />}
            <span
              className={styles.disclosureLabel}
              title={name}
            >
              {name}
            </span>
          </button>
        </span>
        <StatusPill status={group.status} />
        <span
          className={styles.figure}
          role="cell"
        >
          {formatCount(group.places.length, locale)}
        </span>
        <Usdc amount={group.amount_usdc} />
        <span role="cell" />
      </div>
      {open &&
        group.places.map((entry, index) => (
          <PlaceRow
            key={entry.place.id}
            id={sceneIds[index]}
            entry={entry}
            location={entry.place.base_position}
            nested
          />
        ))}
    </>
  );
}

function PayoutRows({
  payout,
  open,
  onToggle,
  sceneCounts,
}: {
  payout: CyclePayout;
  open: boolean;
  onToggle: () => void;
  sceneCounts: Record<string, number>;
}) {
  const locale = useSelector(state => state.translation.locale);
  const id = useId();
  const groups = payoutGroups(payout.places);
  const groupIds = groups.map((_, index) => `${id}-${index}`);
  return (
    <>
      <div
        className={styles.cycleRow}
        role="row"
      >
        <span
          className={styles.cycleCell}
          role="cell"
        >
          <button
            className={styles.disclosure}
            type="button"
            aria-expanded={open}
            aria-controls={open ? groupIds.join(' ') : undefined}
            onClick={onToggle}
          >
            {open ? <CollapseIcon /> : <ExpandIcon />}
            <span className={styles.disclosureLabel}>{formatCycleLabel(payout.cycle, locale)}</span>
          </button>
        </span>
        <StatusPill status={payout.status} />
        <span
          className={styles.figure}
          role="cell"
        >
          {formatCount(payout.places.length, locale)}
        </span>
        <Usdc amount={payout.amount_usdc} />
        <TransactionLink url={payout.tx_url} />
      </div>
      {open &&
        groups.map((group, index) => {
          const [entry] = group.places;
          return group.places.length > 1 ? (
            <WorldRows
              key={entry.place.id}
              id={groupIds[index]}
              group={group}
            />
          ) : (
            <PlaceRow
              key={entry.place.id}
              id={groupIds[index]}
              entry={entry}
              location={placeLocation(entry.place, sceneCounts[entry.place.world_name ?? ''])}
            />
          );
        })}
    </>
  );
}

function UnloadedCycleRow({ cycle }: { cycle: Cycle }) {
  const dispatch = useDispatch();
  const locale = useSelector(state => state.translation.locale);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void dispatch(actions.fetchCyclePayout(cycle)).finally(() => setRetrying(false));
  };
  return (
    <div
      className={styles.cycleRow}
      role="row"
    >
      <span
        className={styles.cycleCell}
        role="cell"
      >
        <span className={styles.unloadedLabel}>{formatCycleLabel(cycle, locale)}</span>
      </span>
      <span
        className={styles.unloadedCell}
        role="cell"
      >
        <span className={styles.unloadedText}>{t('earn.joined.payouts.table.cycle_error')}</span>
        <Button
          className={parts.retryButton}
          variant="secondary"
          size="sm"
          disabled={retrying}
          onClick={retry}
        >
          {t('earn.errors.retry')}
        </Button>
      </span>
    </div>
  );
}

const isLoaded = (row: PayoutRow): row is CyclePayout => !('failed' in row);

/** The payouts, one disclosure row per cycle with its places and Worlds; the newest starts open. */
export function PayoutsTable({ payouts }: { payouts: PayoutRow[] }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set([payouts[0]?.cycle.id]));
  const sceneCounts = useWorldSceneCounts(
    payouts.filter(isLoaded).flatMap(payout => payout.places.map(entry => entry.place)),
  );
  const toggle = (cycleId: number) =>
    setOpen(current => {
      const next = new Set(current);
      if (!next.delete(cycleId)) next.add(cycleId);
      return next;
    });

  return (
    <div
      className={styles.table}
      role="table"
      aria-label={t('earn.joined.payouts.table.label')}
    >
      <div role="rowgroup">
        <div
          className={styles.headerRow}
          role="row"
        >
          {COLUMNS.map(column => (
            <span
              key={column}
              className={styles.headerCell}
              role="columnheader"
            >
              {t(`earn.joined.payouts.table.${column}`)}
            </span>
          ))}
        </div>
      </div>
      <div role="rowgroup">
        {payouts.map(payout =>
          isLoaded(payout) ? (
            <PayoutRows
              key={payout.cycle.id}
              payout={payout}
              open={open.has(payout.cycle.id)}
              onToggle={() => toggle(payout.cycle.id)}
              sceneCounts={sceneCounts}
            />
          ) : (
            <UnloadedCycleRow
              key={payout.cycle.id}
              cycle={payout.cycle}
            />
          ),
        )}
      </div>
    </div>
  );
}
