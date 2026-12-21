import { useCallback, useEffect, type ReactNode } from 'react';
import { Link, NavLink, Navigate, useParams } from 'react-router';
import Text from '/@/atoms/Text';

import { useDispatch, useSelector } from '#store';
import { useAuth } from '/@/hooks/useAuth';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { placePath, type Place } from '/@/lib/places';
import type { SceneTarget } from '/@/lib/sceneTools';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { actions as placesActions, selectors } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { Container } from '../Container';
import { Loader } from '../Loader';
import { Navbar, NavbarItem } from '../Navbar';
import { placeWhere, roleLabel } from '../PlacesPage/format';
import { SignInCard } from '../SignInCard';
import { AnalyticsSection } from './Analytics';
import { EarningsSection } from './sections/Earnings';
import { LiveSection } from './sections/Live';
import { AdminsSection, BansSection } from './sections/Moderation';
import { OverviewSection } from './sections/Overview';
import { ServerLogsSection } from './sections/ServerLogs';
import { SettingsSection } from './sections/Settings';
import { StorageSection } from './sections/Storage';
import styles from './PlacePage.module.css';

export type PlaceSection =
  | 'overview'
  | 'analytics'
  | 'earnings'
  | 'admins'
  | 'bans'
  | 'live'
  | 'logs'
  | 'storage'
  | 'settings';

type MenuGroup = { label: string; items: { value: PlaceSection; label: string }[] };

/** The side menu for a place: Multiplayer Server only when the scene runs one, Analytics behind its flag. */
export function placeMenu(place: Place, flags: { analytics: boolean }): MenuGroup[] {
  const groups: MenuGroup[] = [
    {
      label: t('place.menu.performance'),
      items: [
        { value: 'overview', label: t('place.menu.overview') },
        ...(flags.analytics
          ? [{ value: 'analytics' as const, label: t('place.menu.analytics') }]
          : []),
        { value: 'earnings', label: t('place.menu.earnings') },
      ],
    },
    {
      label: t('place.menu.moderation'),
      items: [
        { value: 'admins', label: t('place.menu.admins') },
        { value: 'bans', label: t('place.menu.bans') },
      ],
    },
    { label: t('place.menu.live'), items: [{ value: 'live', label: t('place.menu.streaming') }] },
  ];
  if (place.multiplayer) {
    groups.push({
      label: t('place.menu.multiplayer'),
      items: [
        { value: 'logs', label: t('place.menu.logs') },
        { value: 'storage', label: t('place.menu.storage') },
      ],
    });
  }
  groups.push({
    label: t('place.menu.setup'),
    items: [{ value: 'settings', label: t('place.menu.settings') }],
  });
  return groups;
}

function SectionBody({
  place,
  section,
  refresh,
}: {
  place: Place;
  section: PlaceSection;
  refresh: () => Promise<SceneTarget | null>;
}): ReactNode {
  switch (section) {
    case 'analytics':
      return <AnalyticsSection place={place} />;
    case 'earnings':
      return <EarningsSection place={place} />;
    case 'admins':
      return (
        <AdminsSection
          place={place}
          refresh={refresh}
        />
      );
    case 'bans':
      return (
        <BansSection
          place={place}
          refresh={refresh}
        />
      );
    case 'live':
      return (
        <LiveSection
          place={place}
          refresh={refresh}
        />
      );
    case 'logs':
      return <ServerLogsSection place={place} />;
    case 'storage':
      return <StorageSection place={place} />;
    case 'settings':
      return <SettingsSection place={place} />;
    default:
      return <OverviewSection place={place} />;
  }
}

export function PlacePage() {
  const { placeId = '', section: requested } = useParams<{ placeId: string; section?: string }>();
  const dispatch = useDispatch();
  const { isSignedIn, isSigningIn, signIn } = useAuth();
  const { isEnabled } = useFeatureFlags();
  const { status, error } = useSelector(state => state.places);
  const place = useSelector(state => selectors.getPlace(state, placeId));

  useEffect(() => {
    if (isSignedIn && status === 'idle') dispatch(placesActions.fetchPlaces());
  }, [isSignedIn, status, dispatch]);

  /** After a stale-scene answer: read the place list again and hand back this place's deployment. */
  const refresh = useCallback(async (): Promise<SceneTarget | null> => {
    if (!place) return null;
    try {
      const places = await dispatch(placesActions.fetchPlaces()).unwrap();
      return places.find(candidate => candidate.key === place.key) ?? null;
    } catch {
      return null;
    }
  }, [dispatch, place?.key]);

  const menu = place ? placeMenu(place, { analytics: isEnabled(FeatureFlag.ANALYTICS) }) : [];
  const sections = menu.flatMap(group => group.items.map(item => item.value));
  const section = (requested ?? 'overview') as PlaceSection;

  let body: ReactNode;
  if (!isSignedIn && !isSigningIn) {
    body = (
      <SignInCard
        onClickSignIn={signIn}
        title={t('places.sign_in')}
      />
    );
  } else if (!place && (status === 'idle' || status === 'loading')) {
    body = <Loader size={70} />;
  } else if (!place) {
    body = (
      <div className={styles.missing}>
        <Text variant="h5">
          {status === 'failed' ? t('places.error') : t('place.not_found.title')}
        </Text>
        <Text variant="body1">
          {status === 'failed' ? error : t('place.not_found.description')}
        </Text>
        <Link to="/places">{t('place.back')}</Link>
      </div>
    );
  } else if (!sections.includes(section)) {
    return (
      <Navigate
        to={placePath(place)}
        replace
      />
    );
  } else {
    body = (
      <div className={styles.layout}>
        <nav
          className={styles.menu}
          aria-label={t('place.menu.label')}
        >
          {menu.map(group => (
            <div
              key={group.label}
              className={styles.group}
            >
              <span className={styles.groupLabel}>{group.label}</span>
              {group.items.map(item => (
                <NavLink
                  key={item.value}
                  to={placePath(place, item.value === 'overview' ? undefined : item.value)}
                  className={styles.item}
                  aria-current={item.value === section ? 'page' : undefined}
                  end
                >
                  {item.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className={styles.body}>
          <SectionBody
            key={`${place.key}:${section}`}
            place={place}
            section={section}
            refresh={refresh}
          />
        </div>
      </div>
    );
  }

  return (
    <main className={styles.page}>
      <Navbar active={NavbarItem.PLACES} />
      <Container>
        <div className={styles.column}>
          <header className={styles.header}>
            <Link
              to="/places"
              className={styles.back}
            >
              ← {t('place.back')}
            </Link>
            {place && (
              <div className={styles.titleRow}>
                {place.thumbnail && (
                  <img
                    className={styles.thumbnail}
                    src={place.thumbnail}
                    alt=""
                  />
                )}
                <div>
                  <Text
                    variant="h4"
                    as="h1"
                  >
                    {place.name}
                  </Text>
                  <Text
                    variant="body2"
                    tone="secondary"
                  >
                    {placeWhere(place)} · {roleLabel(place)}
                  </Text>
                </div>
              </div>
            )}
          </header>
          {body}
        </div>
      </Container>
    </main>
  );
}
