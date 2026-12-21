import { useNavigate } from 'react-router';
import Button from '/@/atoms/Button';

import { useDispatch, useSelector } from '#store';
import type { Place } from '/@/lib/places';
import { explorerUrl } from '/@/modules/store/creatorFund/payouts';
import { actions as placesActions } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { fundLabel } from '../../PlacesPage/format';
import { FundStatus } from '../../PlacesPage/parts';
import { Card, DataState, Section } from './Section';
import styles from './sections.module.css';

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function EarningsSection({ place }: { place: Place }) {
  const { fund: part, fundByKey, fundCycle } = useSelector(state => state.places);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const fund = fundByKey[place.key] ?? null;
  const label = fundLabel(fund);
  const txUrl = explorerUrl(fund?.payout?.tx_url);
  const state =
    part.status === 'succeeded'
      ? { status: 'ready' as const, data: fund }
      : part.status === 'failed'
        ? { status: 'failed' as const, reason: part.error ?? '' }
        : { status: 'loading' as const };

  return (
    <Section
      title={t('place.earnings.title')}
      description={t('place.earnings.description')}
      actions={
        <Button
          variant="outline"
          tone="neutral"
          onClick={() => navigate('/earn')}
        >
          {t('place.earnings.program')}
        </Button>
      }
    >
      <DataState
        state={state}
        onRetry={() => dispatch(placesActions.fetchFundPlaces())}
      >
        {() => (
          <Card>
            <dl className={styles.details}>
              {fundCycle && (
                <>
                  <dt>{t('place.earnings.cycle')}</dt>
                  <dd>
                    {t('place.earnings.cycle_dates', {
                      start: day(fundCycle.start_at),
                      end: day(fundCycle.end_at),
                    })}
                  </dd>
                </>
              )}
              <dt>{t('place.earnings.status')}</dt>
              <dd>
                <FundStatus fund={fund} />
              </dd>
              {fund?.payout && (
                <>
                  <dt>{t('place.earnings.paid')}</dt>
                  <dd>
                    {txUrl ? (
                      <a
                        href={txUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t('place.earnings.paid_amount', { amount: fund.payout.amount_usdc })}
                      </a>
                    ) : (
                      t('place.earnings.paid_amount', { amount: fund.payout.amount_usdc })
                    )}
                  </dd>
                </>
              )}
              {label.reason && (
                <>
                  <dt>{t('place.earnings.reason')}</dt>
                  <dd>{label.reason}</dd>
                </>
              )}
            </dl>
          </Card>
        )}
      </DataState>
    </Section>
  );
}
