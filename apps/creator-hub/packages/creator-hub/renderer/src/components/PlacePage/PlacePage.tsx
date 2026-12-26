import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, useNavigate, useParams } from 'react-router';
import Text from '/@/atoms/Text';

import { useDispatch, useSelector } from '#store';
import { useAuth } from '/@/hooks/useAuth';
import { useFeatureFlags } from '/@/hooks/useFeatureFlags';
import { cx } from '/@/lib/cx';
import { canUseServer, holdingPath, placePath, type Place } from '/@/lib/places';
import { hasInsights } from '/@/lib/sceneInsights';
import { hasGatekeeper, type SceneTarget } from '/@/lib/sceneTools';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { actions as placesActions, selectors } from '/@/modules/store/places';
import { t } from '/@/modules/store/translation/utils';

import { DetailMissing, DetailPage } from '../DetailShell';
import tabStyles from '../DetailTabs/DetailTabs.module.css';
import { Loader } from '../Loader';
import { placeWhere } from '../PlacesPage/format';
import { PlaceRoleValue } from '../PlacesPage/parts';
import { PlaceActions } from './PlaceActions';
import { SignInCard } from '../SignInCard';
import { Title } from '../Title';
import { AnalyticsSection } from './Analytics';
import { LiveSection } from './sections/Live';
import { AdminsSection, BansSection } from './sections/Moderation';
import { OverviewSection } from './sections/Overview';
import { ServerLogsSection } from './sections/ServerLogs';
import { StorageSection } from './sections/Storage';
import styles from './PlacePage.module.css';

export type PlaceSection =
  | 'overview'
  | 'analytics'
  | 'admins'
  | 'bans'
  | 'live'
  | 'logs'
  | 'storage';

type MenuGroup = { label: string; items: { value: PlaceSection; label: string }[] };

/** What the menu depends on beyond the place: the Analytics flag and this network's services. */
export type MenuOptions = { analytics: boolean; gatekeeper: boolean; insights: boolean };

/**
 * The side menu for a place: Analytics behind its flag, Multiplayer Server only when the scene runs
 * one and the account may publish it. Admins, Bans and Live need the network's gatekeeper and Server logs its scene insights
 * service; a network that names neither leaves those sections out.
 */
export function placeMenu(place: Place, options: MenuOptions): MenuGroup[] {
  const groups: MenuGroup[] = [
    {
      label: t('place.menu.performance'),
      items: [
        { value: 'overview', label: t('place.menu.overview') },
        ...(options.analytics
          ? [{ value: 'analytics' as const, label: t('place.menu.analytics') }]
          : []),
      ],
    },
  ];
  if (options.gatekeeper) {
    groups.push(
      {
        label: t('place.menu.moderation'),
        items: [
          { value: 'admins', label: t('place.menu.admins') },
          { value: 'bans', label: t('place.menu.bans') },
        ],
      },
      { label: t('place.menu.live'), items: [{ value: 'live', label: t('place.menu.streaming') }] },
    );
  }
  if (place.multiplayer && canUseServer(place)) {
    groups.push({
      label: t('place.menu.multiplayer'),
      items: [
        ...(options.insights ? [{ value: 'logs' as const, label: t('place.menu.logs') }] : []),
        { value: 'storage', label: t('place.menu.storage') },
      ],
    });
  }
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
    default:
      return <OverviewSection place={place} />;
  }
}

/** The scene's thumbnail beside its name; a picture that fails to load is left out. */
function HeaderThumbnail({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <img
      className={styles.thumbnail}
      src={src}
      alt=""
      data-testid="place-thumbnail"
      onError={() => setFailed(true)}
    />
  );
}

export function PlacePage() {
  const { placeId = '', section: requested } = useParams<{ placeId: string; section?: string }>();
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { isSignedIn, isSigningIn, signIn } = useAuth();
  const { isEnabled } = useFeatureFlags();
  const flagsStatus = useSelector(state => state.featureFlags.status);
  const flagsSettled = flagsStatus === 'succeeded' || flagsStatus === 'failed';
  const { status, error } = useSelector(state => state.places);
  const place = useSelector(state => selectors.getPlace(state, placeId));

  // A loaded list can predate a publish: a place missing from it is read once more before the page
  // says it does not exist.
  const [reread, setReread] = useState<{ id: string; done: boolean; error?: string } | null>(null);
  useEffect(() => {
    if (!isSignedIn) return;
    if (status === 'idle') {
      dispatch(placesActions.fetchPlaces());
    } else if (status === 'succeeded' && !place && reread?.id !== placeId) {
      setReread({ id: placeId, done: false });
      void dispatch(placesActions.fetchPlaces({ fresh: true })).then(action => {
        const error = placesActions.fetchPlaces.rejected.match(action)
          ? action.error.message || t('places.error')
          : undefined;
        setReread(current =>
          current?.id === placeId ? { id: placeId, done: true, error } : current,
        );
      });
    }
  }, [isSignedIn, status, place, placeId, reread?.id, dispatch]);
  const rereading = status === 'succeeded' && !(reread?.id === placeId && reread.done);
  // The read again failed: the place may exist, so the page says it could not read, not that it
  // is gone.
  const rereadError = reread?.id === placeId ? reread.error : undefined;

  /** After a stale-scene answer: read the place list again and hand back this place's deployment. */
  const refresh = useCallback(async (): Promise<SceneTarget | null> => {
    if (!place) return null;
    try {
      const places = await dispatch(placesActions.fetchPlaces({ fresh: true })).unwrap();
      return places.find(candidate => candidate.key === place.key) ?? null;
    } catch {
      return null;
    }
  }, [dispatch, place?.key]);

  const menu = place
    ? placeMenu(place, {
        analytics: isEnabled(FeatureFlag.ANALYTICS),
        gatekeeper: hasGatekeeper(),
        insights: hasInsights(),
      })
    : [];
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
  } else if (!place && (status === 'idle' || status === 'loading' || rereading)) {
    body = <Loader size={70} />;
  } else if (!place) {
    const failed = status === 'failed' || rereadError !== undefined;
    body = (
      <DetailMissing
        message={failed ? t('places.error') : t('place.not_found.title')}
        description={
          failed ? (rereadError ?? error ?? undefined) : t('place.not_found.description')
        }
      />
    );
  } else if (!sections.includes(section) && section === 'analytics' && !flagsSettled) {
    // Analytics sits behind a flag: wait for the flags before sending its link back to Overview.
    body = <Loader size={70} />;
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
              role="group"
              aria-labelledby={`place-menu-${group.items[0].value}`}
              className={styles.group}
            >
              <span
                id={`place-menu-${group.items[0].value}`}
                className={styles.groupLabel}
              >
                {group.label}
              </span>
              <div className={styles.groupLinks}>
                {group.items.map(item => (
                  <NavLink
                    key={item.value}
                    to={placePath(place, item.value === 'overview' ? undefined : item.value)}
                    className={cx(tabStyles.link, styles.tab)}
                    aria-current={item.value === section ? 'page' : undefined}
                    end
                  >
                    {item.label}
                  </NavLink>
                ))}
              </div>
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
    <DetailPage>
      <header className={styles.header}>
        {place?.thumbnail && <HeaderThumbnail src={place.thumbnail} />}
        <div className={styles.headerMain}>
          <div className={styles.titleRow}>
            <Title
              value={place?.name ?? t('places.title')}
              onBack={() => navigate('/places')}
            />
            {place && <PlaceActions place={place} />}
          </div>
          {place && (
            <div className={styles.subline}>
              <Text
                variant="body2"
                tone="secondary"
              >
                {placeWhere(place)}
              </Text>
              <PlaceRoleValue place={place} />
              {holdingPath(place) && (
                <Link
                  className={styles.holdingLink}
                  to={holdingPath(place)!}
                >
                  {t(place.world ? 'places.list.open_world' : 'places.list.open_land')}
                </Link>
              )}
            </div>
          )}
        </div>
      </header>
      {body}
    </DetailPage>
  );
}
