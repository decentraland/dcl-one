import { useCallback, useEffect, useMemo } from 'react';
import { Link, useNavigate } from 'react-router';
import Button from '/@/atoms/Button';
import { Select, SelectOption } from '/@/atoms/Select';
import { Tab, Tabs } from '/@/atoms/Tabs';
import Text from '/@/atoms/Text';

import { useDispatch, useSelector } from '#store';
import { useAuth } from '/@/hooks/useAuth';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { cx } from '/@/lib/cx';
import { placePath } from '/@/lib/places';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import {
  actions as placesActions,
  selectors,
  type PlaceFilter,
  type PlaceRow,
  type PlaceSort,
} from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { Container } from '../Container';
import { Loader } from '../Loader';
import { SpaceUsed } from '../ManagePage/SpaceUsed';
import { Navbar, NavbarItem } from '../Navbar';
import { Search } from '../Search';
import { SignInCard } from '../SignInCard';
import {
  formatCount,
  formatExportDate,
  fundLabel,
  needLabel,
  placeWhere,
  roleLabel,
  trendLabel,
} from './format';
import styles from './PlacesPage.module.css';

const FILTERS: PlaceFilter[] = ['all', 'worlds', 'genesis', 'pinned'];
const SORTS: PlaceSort[] = ['attention', 'visitors', 'name'];

function countFor(rows: PlaceRow[], filter: PlaceFilter) {
  if (filter === 'worlds') return rows.filter(row => row.place.kind === 'world').length;
  if (filter === 'genesis') return rows.filter(row => row.place.kind === 'land').length;
  if (filter === 'pinned') return rows.filter(row => row.pinned).length;
  return rows.length;
}

function Totals({ rows, analytics }: { rows: PlaceRow[]; analytics: boolean }) {
  const fund = useSelector(state => state.places.fund.status);
  const visitors = rows.reduce<number | null>(
    (sum, row) => (row.visitors === null ? sum : (sum ?? 0) + row.visitors),
    null,
  );
  const live = rows.reduce<number | null>(
    (sum, row) => (row.live === null ? sum : (sum ?? 0) + row.live),
    null,
  );
  const inProgram = rows.filter(row => row.fund?.status === 'in_program').length;
  const attention = rows.filter(row => row.needs.length > 0).length;
  return (
    <dl className={styles.totals}>
      {analytics && (
        <div className={styles.total}>
          <dt>{t('places.totals.visitors')}</dt>
          <dd>{formatCount(visitors)}</dd>
        </div>
      )}
      <div className={styles.total}>
        <dt>{t('places.totals.live')}</dt>
        <dd>
          {live === null ? '–' : t('places.totals.people', { count: live })}
          {live !== null && <span className={styles.liveTag}>{t('places.live')}</span>}
        </dd>
      </div>
      <div className={styles.total}>
        <dt>{t('places.totals.fund')}</dt>
        <dd>
          {fund === 'succeeded' ? t('places.totals.fund_places', { count: inProgram }) : '–'}
          <Link
            className={styles.totalLink}
            to="/earn"
          >
            {t('places.totals.fund_link')}
          </Link>
        </dd>
      </div>
      <div className={styles.total}>
        <dt>{t('places.totals.attention')}</dt>
        <dd>{attention}</dd>
      </div>
    </dl>
  );
}

function Row({ row, analytics }: { row: PlaceRow; analytics: boolean }) {
  const dispatch = useDispatch();
  const fund = fundLabel(row.fund);
  const trend = trendLabel(row.trend);
  return (
    <tr>
      <td>
        <div className={styles.placeCell}>
          <button
            type="button"
            className={cx(styles.pin, row.pinned && styles.pinned)}
            aria-pressed={row.pinned}
            aria-label={t(row.pinned ? 'places.list.unpin' : 'places.list.pin', {
              name: row.place.name,
            })}
            onClick={() => dispatch(placesActions.togglePin(row.place.key))}
          >
            ★
          </button>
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
      <td>{roleLabel(row.place)}</td>
      {analytics && (
        <td>
          <span className={styles.number}>{formatCount(row.visitors)}</span>
          {trend && (
            <span
              className={cx(
                styles.trend,
                row.trend !== null && row.trend > 0 && styles.up,
                row.trend !== null && row.trend < 0 && styles.down,
              )}
            >
              {trend}
            </span>
          )}
        </td>
      )}
      <td>
        {row.live === null ? (
          '–'
        ) : (
          <span className={cx(styles.number, row.live > 0 && styles.liveCount)}>
            {row.live > 0 && '● '}
            {formatCount(row.live)}
          </span>
        )}
      </td>
      <td>
        <div>{fund.status}</div>
        {fund.reason && <div className={styles.where}>{fund.reason}</div>}
      </td>
      <td>
        {row.needs.length ? (
          <ul className={styles.needs}>
            {row.needs.map(need => (
              <li key={need}>{needLabel(need)}</li>
            ))}
          </ul>
        ) : (
          <span className={styles.where}>{t('places.needs.nothing')}</span>
        )}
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
  const { status, error, filter, sortBy, searchQuery, exportedAt, watchlist } = useSelector(
    state => state.places,
  );
  const rows = useSelector(selectors.getRows);
  const visible = useSelector(selectors.getVisibleRows);
  const sorts = useMemo(() => SORTS.filter(sort => analytics || sort !== 'visitors'), [analytics]);

  useEffect(() => {
    if (isSignedIn && status === 'idle') dispatch(placesActions.fetchPlaces());
  }, [isSignedIn, status, dispatch]);

  useEffect(() => {
    const address = wallet?.toLowerCase();
    if (isSignedIn && address && watchlist.address !== address) {
      dispatch(placesActions.loadPinnedPlaces({ address }));
    }
  }, [isSignedIn, wallet, watchlist.address, dispatch]);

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
            <div>
              <Text
                variant="h4"
                as="h1"
              >
                {t('places.title')}
              </Text>
              <Text
                variant="body1"
                tone="secondary"
              >
                {t('places.description')}
              </Text>
            </div>
            <div className={styles.headerActions}>
              <Button
                variant="outline"
                tone="neutral"
                onClick={() => navigate('/scenes')}
              >
                {t('places.actions.publish')}
              </Button>
            </div>
          </header>
          {!isSignedIn && !isSigningIn ? (
            <SignInCard
              onClickSignIn={signIn}
              title={t('places.sign_in')}
            />
          ) : status === 'idle' || status === 'loading' ? (
            <Loader size={70} />
          ) : status === 'failed' ? (
            <div className={styles.empty}>
              <Text variant="h5">{t('places.error')}</Text>
              <Text variant="body1">{error}</Text>
              <Button onClick={() => dispatch(placesActions.fetchPlaces())}>
                {t('places.actions.retry')}
              </Button>
            </div>
          ) : rows.length === 0 ? (
            <div className={styles.empty}>
              <Text variant="h5">{t('places.empty.title')}</Text>
              <Text variant="body1">{t('places.empty.description')}</Text>
            </div>
          ) : (
            <>
              <Totals
                rows={rows}
                analytics={analytics}
              />
              {(filter === 'all' || filter === 'worlds') &&
                rows.some(row => row.place.kind === 'world') && <SpaceUsed />}
              <div className={styles.toolbar}>
                <Tabs
                  value={filter}
                  onChange={value => dispatch(placesActions.setFilter(value as PlaceFilter))}
                >
                  {FILTERS.map(value => (
                    <Tab
                      key={value}
                      value={value}
                      label={`${t(`places.filters.${value}`)} ${countFor(rows, value)}`}
                    />
                  ))}
                </Tabs>
                <div className={styles.toolbarEnd}>
                  <Search
                    placeholder={t('places.search')}
                    defaultValue={searchQuery}
                    onChange={handleSearch}
                    inputProps={{ 'aria-label': t('places.search') }}
                  />
                  <Select
                    aria-label={t('places.sort.label')}
                    value={sorts.includes(sortBy) ? sortBy : 'attention'}
                    onChange={value => dispatch(placesActions.setSortBy(value as PlaceSort))}
                  >
                    {sorts.map(value => (
                      <SelectOption
                        key={value}
                        value={value}
                      >
                        {t(`places.sort.${value}`)}
                      </SelectOption>
                    ))}
                  </Select>
                </div>
              </div>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('places.columns.place')}</th>
                    <th scope="col">{t('places.columns.role')}</th>
                    {analytics && <th scope="col">{t('places.columns.visitors')}</th>}
                    <th scope="col">{t('places.columns.now')}</th>
                    <th scope="col">{t('places.columns.fund')}</th>
                    <th scope="col">{t('places.columns.needs')}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map(row => (
                    <Row
                      key={row.place.key}
                      row={row}
                      analytics={analytics}
                    />
                  ))}
                </tbody>
              </table>
              {visible.length === 0 && (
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
                className={styles.freshness}
              >
                {analytics && exportedAt
                  ? t('places.freshness.with_export', { date: formatExportDate(exportedAt) })
                  : t('places.freshness.live_only')}
              </Text>
            </>
          )}
        </div>
      </Container>
    </main>
  );
}
