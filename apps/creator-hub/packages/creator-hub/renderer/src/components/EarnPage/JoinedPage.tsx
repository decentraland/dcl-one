import { useId, useState } from 'react';
import { Tabs as Tab, TabsBar } from '@dcl/one-ui';

import { analytics } from '#preload';
import { useSelector } from '#store';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { selectors, type PayoutSetupStep } from '/@/modules/store/creatorFund';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import type { TranslationPath } from '/@/modules/store/translation/types';
import { t } from '/@/modules/store/translation/utils';

import { NotificationDot } from '../NotificationDot';

import { EarnHeader } from './joined/EarnHeader';
import { LeaderboardTab } from './joined/LeaderboardTab';
import { MyPlacesTab } from './joined/MyPlacesTab';
import { PayoutSetupBanner } from './joined/PayoutSetupBanner';
import { PayoutsLocked } from './joined/PayoutsLocked';
import { PayoutsTab, type PayoutSetupRequest } from './joined/PayoutsTab';
import styles from './JoinedPage.module.css';

export type JoinedTab = 'leaderboard' | 'my_places' | 'payouts';

const TABS: { id: JoinedTab; label: TranslationPath }[] = [
  { id: 'leaderboard', label: 'earn.joined.tabs.leaderboard' },
  { id: 'my_places', label: 'earn.joined.tabs.my_places' },
  { id: 'payouts', label: 'earn.joined.tabs.payouts' },
];

type PanelProps = {
  payoutEnabled: boolean;
  setupRequest: PayoutSetupRequest | null;
  onSetupRequestHandled: () => void;
};

const PANELS: Record<JoinedTab, (props: PanelProps) => React.ReactNode> = {
  leaderboard: () => <LeaderboardTab />,
  my_places: () => <MyPlacesTab />,
  payouts: ({ payoutEnabled, setupRequest, onSetupRequestHandled }) =>
    payoutEnabled ? (
      <PayoutsTab
        request={setupRequest}
        onRequestHandled={onSetupRequestHandled}
      />
    ) : (
      <PayoutsLocked />
    ),
};

/** The Creator Fund page for a joined user: the Leaderboard, My Places and Payouts tabs. */
export function JoinedPage({
  tab,
  onTabChange,
}: {
  tab: JoinedTab;
  onTabChange: (tab: JoinedTab) => void;
}) {
  const id = useId();
  const payoutEnabled = useFeatureFlags().isEnabled(FeatureFlag.CREATOR_FUND_PAYOUT);
  const hasLeaderboard = useSelector(state => selectors.getLeaderboardCycles(state).length > 0);
  const payoutSetupPending = useSelector(selectors.isPayoutSetupPending);
  const [setupRequest, setSetupRequest] = useState<PayoutSetupRequest | null>(null);
  const fillsWindow = useSelector(state =>
    tab === 'leaderboard'
      ? state.creatorFund.cycles.status === 'succeeded' &&
        selectors.getLeaderboardCycles(state).length === 0
      : tab === 'payouts' && (!payoutEnabled || state.creatorFund.payouts.data?.length === 0),
  );
  const viewTab = (next: JoinedTab) => {
    void analytics.track('Creator Fund Tab Viewed', {
      tab: next === 'leaderboard' && !hasLeaderboard ? 'home' : next,
    });
    onTabChange(next);
  };
  const takeSetupStep = (step: PayoutSetupStep) => {
    void analytics.track('Creator Fund Payout Banner Clicked', { step });
    if (tab !== 'payouts') viewTab('payouts');
    if (step === 'add_wallet') setSetupRequest({ step, id: Date.now() });
  };
  return (
    <div
      className={styles.page}
      data-bottom={fillsWindow ? 'flush' : 'padded'}
    >
      <svg
        className={styles.gradientDefs}
        aria-hidden
      >
        <defs>
          <linearGradient
            id="cf-cerise"
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop
              offset="0"
              stopColor="var(--primary)"
            />
            <stop
              offset="1"
              stopColor="var(--lavender)"
            />
          </linearGradient>
        </defs>
      </svg>
      <EarnHeader />
      <PayoutSetupBanner onAction={takeSetupStep} />
      <TabsBar
        className={styles.sectionTabs}
        appearance="creator"
        activation="manual"
        label={t('earn.joined.sections')}
      >
        {TABS.map(({ id: tabId, label }) => {
          const dotted = tabId === 'payouts' && payoutSetupPending && tab !== 'payouts';
          return (
            <Tab
              key={tabId}
              appearance="creator"
              selected={tab === tabId}
              onClick={() => {
                if (tab !== tabId) viewTab(tabId);
              }}
              id={`${id}-${tabId}`}
              aria-controls={`${id}-panel`}
              aria-label={dotted ? t('earn.joined.tabs.payouts_pending') : undefined}
              label={
                <span className={styles.tabLabel}>
                  {t(tabId === 'leaderboard' && !hasLeaderboard ? 'earn.joined.tabs.home' : label)}
                  {dotted && <NotificationDot />}
                </span>
              }
            />
          );
        })}
      </TabsBar>
      <div
        className={styles.tabPanel}
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${tab}`}
      >
        {PANELS[tab]({
          payoutEnabled,
          setupRequest,
          onSetupRequestHandled: () => setSetupRequest(null),
        })}
      </div>
    </div>
  );
}
