import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import IconButton from '/@/atoms/IconButton';
import { PushPinIcon } from '/@/atoms/icons-material';
import Text from '/@/atoms/Text';

import { useDispatch, useSelector } from '#store';
import { useAuth } from '/@/hooks/useAuth';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { canUnpublish, holdingPath, placePath, type EmptyHolding, type Place } from '/@/lib/places';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { actions as managementActions } from '/@/modules/store/management';
import {
  actions as placesActions,
  selectors,
  type PlaceFilter,
  type PlaceRow,
  type PlaceSort,
} from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { Container } from '../Container';
import { Dropdown } from '../Dropdown';
import { FiltersBar } from '../FiltersBar';
import { FilterPills, SearchField, SelectField, type FilterOption } from '../FiltersBar/controls';
import { Loader } from '../Loader';
import { EmptyState } from '../Holdings/EmptyState';
import { SpaceUsed } from '../Holdings/SpaceUsed';
import { Navbar, NavbarItem } from '../Navbar';
import { StatsRow } from '../PlacePage/Analytics/StatsRow';
import { SignInCard } from '../SignInCard';
import { Title } from '../Title';
import { formatCount, formatExportDate, formatWeek, placeWhere } from './format';
import { LiveCount, PlaceRoleValue, Trend } from './parts';
import { UnpublishPlaceModal } from './UnpublishPlaceModal';
import styles from './PlacesPage.module.css';

type ListFilter = Exclude<PlaceFilter, 'all'>;

const FILTERS: FilterOption<ListFilter>[] = [
  { value: 'worlds', label: 'places.filters.worlds' },
  { value: 'genesis', label: 'places.filters.genesis' },
  { value: 'pinned', label: 'places.filters.pinned' },
];

const SORTS: FilterOption<PlaceSort>[] = [
  { value: 'visitors', label: 'places.sort.visitors' },
  { value: 'name', label: 'places.sort.name' },
];

function Totals({ rows, analytics }: { rows: PlaceRow[]; analytics: boolean }) {
  const visitors = rows.reduce<number | null>(
    (sum, row) => (row.visitors === null ? sum : (sum ?? 0) + row.visitors),
    null,
  );
  const live = rows.reduce<number | null>(
    (sum, row) => (row.live === null ? sum : (sum ?? 0) + row.live),
    null,
  );
  return (
    <div className={styles.totals}>
      <StatsRow
        stats={[
          ...(analytics
            ? [
                {
                  label: t('places.totals.visitors'),
                  tooltip: t('places.totals.visitors_tip'),
                  value: formatCount(visitors),
                },
              ]
            : []),
          {
            label: t('places.totals.live'),
            tooltip: t('places.totals.live_tip'),
            value: live === null ? '–' : t('places.totals.people', { count: live }),
          },
        ]}
      />
    </div>
  );
}

/** Opens the World or LAND page, where settings, access and roles live. */
function holdingOption(place: Place, navigate: (path: string) => void) {
  const path = holdingPath(place);
  if (!path) return [];
  const text = t(place.world ? 'places.list.open_world' : 'places.list.open_land');
  return [{ text, handler: () => navigate(path) }];
}

/** A click on the row opens the place, unless it landed on one of the row's own controls. */
const fromControl = (event: MouseEvent) =>
  (event.target as HTMLElement).closest('a, button, [role="menu"], [role="menuitem"]') !== null;

function Row({
  row,
  analytics,
  onUnpublish,
}: {
  row: PlaceRow;
  analytics: boolean;
  onUnpublish: (place: Place) => void;
}) {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  return (
    <tr
      className={styles.row}
      onClick={event => {
        if (!fromControl(event)) navigate(placePath(row.place));
      }}
    >
      <td>
        <div className={styles.placeCell}>
          <IconButton
            size="small"
            className={styles.pin}
            data-pinned={row.pinned || undefined}
            aria-pressed={row.pinned}
            aria-label={t(row.pinned ? 'places.list.unpin' : 'places.list.pin', {
              name: row.place.name,
            })}
            onClick={() => dispatch(placesActions.togglePin(row.place.key))}
          >
            <PushPinIcon fontSize="small" />
          </IconButton>
          <div>
            <Link
              className={styles.placeName}
              to={placePath(row.place)}
            >
              {row.place.name}
            </Link>
            <div className={styles.where}>
              {placeWhere(row.place)}
              {row.place.multiplayer && ` · ${t('places.multiplayer_server')}`}
            </div>
          </div>
        </div>
      </td>
      <td>
        <PlaceRoleValue place={row.place} />
      </td>
      {analytics && (
        <td>
          <span className={styles.number}>{formatCount(row.visitors)}</span>
          <Trend trend={row.trend} />
        </td>
      )}
      <td>
        <LiveCount live={row.live} />
      </td>
      <td className={styles.menuCell}>
        <Dropdown
          label={t('menu.options_for', { name: row.place.name })}
          options={[
            { text: t('places.list.open'), handler: () => navigate(placePath(row.place)) },
            ...holdingOption(row.place, navigate),
            ...(!canUnpublish(row.place)
              ? []
              : [
                  {
                    text: t('place.unpublish.action'),
                    handler: () => onUnpublish(row.place),
                    tone: 'danger' as const,
                    divider: true,
                  },
                ]),
          ]}
        />
      </td>
    </tr>
  );
}

/** A World or LAND with nothing published: its row opens its World or LAND page. */
function HoldingRow({ holding, analytics }: { holding: EmptyHolding; analytics: boolean }) {
  const navigate = useNavigate();
  return (
    <tr
      className={styles.row}
      onClick={event => {
        if (!fromControl(event)) navigate(holding.path);
      }}
    >
      <td>
        <div className={styles.placeCell}>
          <span className={styles.pinSpace} />
          <div>
            <Link
              className={styles.placeName}
              to={holding.path}
            >
              {holding.name}
            </Link>
            <div className={styles.where}>
              {t(holding.kind === 'world' ? 'places.list.empty_world' : 'places.list.empty_land')}
            </div>
          </div>
        </div>
      </td>
      <td>
        <PlaceRoleValue place={holding} />
      </td>
      {analytics && <td className={styles.none}>–</td>}
      <td className={styles.none}>–</td>
      <td className={styles.menuCell}>
        <Dropdown
          label={t('menu.options_for', { name: holding.name })}
          options={[
            { text: t('places.list.open'), handler: () => navigate(holding.path) },
            { text: t('places.list.publish'), handler: () => navigate('/scenes') },
          ]}
        />
      </td>
    </tr>
  );
}

export function PlacesPage() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { isSignedIn, isSigningIn, signIn, wallet } = useAuth();
  const { isEnabled } = useFeatureFlags();
  const analytics = isEnabled(FeatureFlag.ANALYTICS);
  const flagsStatus = useSelector(state => state.featureFlags.status);
  const flagsSettled = flagsStatus === 'succeeded' || flagsStatus === 'failed';
  const { status, error, filter, sortBy, searchQuery, exportedAt, watchlist } = useSelector(
    state => state.places,
  );
  const rows = useSelector(selectors.getRows);
  const latestWeek = rows.reduce<number | null>(
    (latest, row) =>
      row.week !== null && (latest === null || row.week > latest) ? row.week : latest,
    null,
  );
  const [unpublishing, setUnpublishing] = useState<Place | null>(null);
  const visible = useSelector(selectors.getVisibleRows);
  const holdings = useSelector(selectors.getVisibleHoldings);
  const hasWorlds = useSelector(
    state =>
      state.places.places.some(place => place.kind === 'world') ||
      state.places.emptyHoldings.some(holding => holding.kind === 'world'),
  );
  const holdingCount = useSelector(state => state.places.emptyHoldings.length);
  const holdingsStatus = useSelector(state => state.places.holdings.status);
  const holdingsSettled = useSelector(state => state.places.holdingsSettled);
  const streamOnlyListed = useSelector(state => state.places.streamOnlyListed);
  const adminsListed = useSelector(state => state.places.adminsListed);
  const adminsNotice = !adminsListed && (
    <Alert
      severity="warning"
      action={
        <Button
          variant="text"
          onClick={() => dispatch(placesActions.fetchPlaces({ fresh: true }))}
        >
          {t('places.actions.retry')}
        </Button>
      }
    >
      {t('places.list.admins_failed')}
    </Alert>
  );
  const holdingsNotice = (holdingsStatus === 'failed' || !streamOnlyListed) && (
    <Alert
      severity="warning"
      action={
        <Button
          variant="text"
          onClick={() => dispatch(placesActions.fetchPlaces({ fresh: true }))}
        >
          {t('places.actions.retry')}
        </Button>
      }
    >
      {t('places.list.holdings_failed')}
    </Alert>
  );
  // A read again that failed keeps the list on screen, which may be out of date.
  const rereadNotice = status === 'succeeded' && error && (
    <Alert
      severity="warning"
      action={
        <Button
          variant="text"
          onClick={() => dispatch(placesActions.fetchPlaces({ fresh: true }))}
        >
          {t('places.actions.retry')}
        </Button>
      }
    >
      {t('places.list.reread_failed')}
    </Alert>
  );
  const hasStorageStats = useSelector(state => state.management.storageStats !== null);
  const sorts = useMemo(
    () => SORTS.filter(sort => analytics || sort.value !== 'visitors'),
    [analytics],
  );

  // Without Analytics there are no visitor numbers to sort by, so the list sorts by name. Until the
  // flags load, Analytics is not known to be off.
  useEffect(() => {
    if (flagsSettled && !analytics && sortBy === 'visitors') {
      dispatch(placesActions.setSortBy('name'));
    }
  }, [flagsSettled, analytics, sortBy, dispatch]);

  // Read again on every visit: a publish, an unpublish on a World or LAND page or a LAND transfer
  // refresh only their own stores. The list on screen stays while the read runs, and the read is a
  // fresh one, so it joins no read started before the change.
  const reread = useRef(true);
  useEffect(() => {
    if (!isSignedIn) return;
    if (status === 'idle') {
      dispatch(placesActions.fetchPlaces());
    } else if (reread.current && status !== 'loading') {
      dispatch(placesActions.fetchPlaces({ fresh: true }));
    }
    reread.current = false;
  }, [isSignedIn, status, dispatch]);

  useEffect(() => {
    const address = wallet?.toLowerCase();
    if (isSignedIn && address && watchlist.address !== address) {
      dispatch(placesActions.loadPinnedPlaces({ address }));
    }
  }, [isSignedIn, wallet, watchlist.address, dispatch]);

  // The Worlds storage budget is read with the World pages' data; Places asks for it itself.
  useEffect(() => {
    if (isSignedIn && wallet && hasWorlds && !hasStorageStats) {
      dispatch(managementActions.fetchStorageStats({ address: wallet }));
      dispatch(managementActions.fetchAccountHoldings({ address: wallet }));
    }
  }, [isSignedIn, wallet, hasWorlds, hasStorageStats, dispatch]);

  const handleSearch = useCallback(
    (value: string) => dispatch(placesActions.setSearchQuery(value)),
    [dispatch],
  );

  return (
    <main className={styles.page}>
      <Navbar active={NavbarItem.PLACES} />
      <Container>
        <div className={styles.column}>
          <header className={styles.header}>
            <div className={styles.heading}>
              <Title value={t('places.title')} />
              <Text
                variant="body1"
                tone="secondary"
              >
                {t('places.description')}
              </Text>
            </div>
            <Button
              variant="outline"
              tone="neutral"
              onClick={() => navigate('/scenes')}
            >
              {t('places.actions.publish')}
            </Button>
          </header>
          {!isSignedIn && !isSigningIn ? (
            <SignInCard
              onClickSignIn={signIn}
              title={t('places.sign_in')}
            />
          ) : status === 'idle' || status === 'loading' ? (
            <Loader size={70} />
          ) : status === 'failed' ? (
            <EmptyState
              title={t('places.error')}
              description={error ?? undefined}
              action={{
                label: t('places.actions.retry'),
                variant: 'primary',
                onClick: () => dispatch(placesActions.fetchPlaces()),
              }}
            />
          ) : rows.length === 0 && holdingCount === 0 && !holdingsSettled ? (
            // The empty Worlds and LAND may still fill the list. Once read, reading them again
            // (a visit, Try again) keeps the empty state on screen.
            <Loader size={70} />
          ) : rows.length === 0 && holdingCount === 0 ? (
            <>
              {rereadNotice}
              {holdingsNotice}
              {adminsNotice}
              <EmptyState
                icon="world"
                title={t('places.empty.title')}
                description={t('places.empty.description')}
                action={{
                  label: t('places.actions.publish'),
                  variant: 'primary',
                  onClick: () => navigate('/scenes'),
                }}
              />
            </>
          ) : (
            <>
              {rereadNotice}
              <Totals
                rows={rows}
                analytics={analytics}
              />
              {(filter === 'all' || filter === 'worlds') && hasWorlds && <SpaceUsed />}
              <FiltersBar>
                <Text variant="h6">
                  {t('places.results', { count: visible.length + holdings.length })}
                </Text>
                <>
                  <FilterPills
                    label="places.filters.label"
                    options={FILTERS}
                    value={filter === 'all' ? undefined : filter}
                    onChange={value => dispatch(placesActions.setFilter(value ?? 'all'))}
                  />
                  <SearchField
                    placeholder="places.search"
                    defaultValue={searchQuery}
                    onSearch={handleSearch}
                  />
                  <SelectField
                    label="places.sort.label"
                    value={sorts.some(sort => sort.value === sortBy) ? sortBy : 'name'}
                    options={sorts}
                    onChange={value => dispatch(placesActions.setSortBy(value))}
                  />
                </>
              </FiltersBar>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('places.columns.place')}</th>
                    <th scope="col">{t('places.columns.role')}</th>
                    {analytics && <th scope="col">{t('places.columns.visitors')}</th>}
                    <th scope="col">{t('places.columns.now')}</th>
                    <th scope="col">
                      <span className={styles.visuallyHidden}>{t('places.columns.actions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map(row => (
                    <Row
                      key={row.place.key}
                      row={row}
                      analytics={analytics}
                      onUnpublish={setUnpublishing}
                    />
                  ))}
                  {holdings.map(holding => (
                    <HoldingRow
                      key={holding.key}
                      holding={holding}
                      analytics={analytics}
                    />
                  ))}
                </tbody>
              </table>
              {holdingsStatus === 'loading' && (
                <Text
                  variant="body2"
                  tone="secondary"
                  role="status"
                >
                  {t('places.list.holdings_loading')}
                </Text>
              )}
              {holdingsNotice}
              {adminsNotice}
              {visible.length === 0 && holdings.length === 0 && (
                <Text
                  variant="body2"
                  tone="secondary"
                  className={styles.noMatch}
                >
                  {t('places.list.no_match')}
                </Text>
              )}
              <Text
                variant="body2"
                tone="secondary"
              >
                {analytics && exportedAt
                  ? latestWeek !== null
                    ? t('places.freshness.with_week', {
                        week: formatWeek(latestWeek),
                        date: formatExportDate(exportedAt),
                      })
                    : t('places.freshness.with_export', { date: formatExportDate(exportedAt) })
                  : t('places.freshness.live_only')}
              </Text>
            </>
          )}
        </div>
      </Container>
      {unpublishing && (
        <UnpublishPlaceModal
          place={unpublishing}
          onClose={() => setUnpublishing(null)}
        />
      )}
    </main>
  );
}
