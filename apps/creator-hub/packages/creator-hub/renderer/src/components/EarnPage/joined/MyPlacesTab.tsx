import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import type { CreatorFundPlace, CycleMetrics } from '/shared/types/creator-fund';

import { analytics } from '#preload';
import { useDispatch, useSelector } from '#store';
import type { DayRange, LocationMetrics } from '/@/lib/metricsApi';
import { actions, selectors } from '/@/modules/store/creatorFund';
import { cycleDayRange, formatCycleLabel } from '/@/modules/store/creatorFund/utils';
import { t } from '/@/modules/store/translation/utils';

import { MapPinIcon, NewPlayersIcon, PlaytimeIcon, RetentionIcon } from '../icons';

import {
  formatCount,
  formatDate,
  formatRatio,
  formatTime,
  metricValue,
  placeLocation,
  placeTitle,
} from './format';
import { MyPlacesEmpty } from './MyPlacesEmpty';
import {
  CycleSelect,
  ListState,
  MetricStat,
  StatusChip,
  type ChipProps,
  type MetricReading,
} from './parts';
import { useWorldSceneCounts } from './useWorldSceneCounts';
import parts from './parts.module.css';
import styles from './MyPlacesTab.module.css';

const SECONDS_PER_MINUTE = 60;
const NO_CYCLE = 'current';

const chipOf = (place: CreatorFundPlace): ChipProps => {
  if (place.status === 'in_program' || place.status === 'eligible') return { status: 'in_program' };
  if (place.status === 'replaced') return { status: 'replaced' };
  return { status: 'not_eligible', reasons: place.reasons };
};

const hasStats = (place: CreatorFundPlace) =>
  place.status === 'in_program' || place.status === 'replaced';

const chipsInProgram = (place: CreatorFundPlace) => chipOf(place).status === 'in_program';

const inProgramFirst = (places: CreatorFundPlace[]) =>
  [...places].sort((a, b) => Number(chipsInProgram(b)) - Number(chipsInProgram(a)));

/** A place's three stats over the shown cycle; `null` is "No data". */
type PlaceStatValues = {
  newPlayers: number | null;
  d3Retention: number | null;
  playtimeSeconds: number | null;
};

type PlaceMetricsReading = { status: 'loading' } | { status: 'ready'; values: PlaceStatValues };

/** The running cycle's totals, summed live by the analytics API over the cycle's days. */
const rangeValues = (location: LocationMetrics | undefined): PlaceStatValues => ({
  newPlayers: metricValue(location, 'new_decentraland_players_range'),
  d3Retention: metricValue(location, 'd3_retention_rate_range'),
  playtimeSeconds: metricValue(location, 'active_playtime_seconds_range'),
});

/**
 * The totals the Creator Fund service stored for a place, only when they were summed over `days`,
 * the shown cycle's own. Totals over any other days are not this cycle's, so they read as none.
 */
const storedFor = (place: CreatorFundPlace, days: DayRange | null): CycleMetrics | null => {
  const stored = place.cycle_metrics;
  return stored && days && stored.from === days.from && stored.to === days.to ? stored : null;
};

/** A closed cycle's totals, as the Creator Fund service stored them. */
const storedValues = (metrics: CycleMetrics | null): PlaceStatValues => ({
  newPlayers: metrics?.new_decentraland_players ?? null,
  d3Retention: metrics?.d3_retention_rate ?? null,
  playtimeSeconds: metrics?.active_playtime_seconds ?? null,
});

/**
 * When a closed cycle's stored totals were last summed, while any can still change; `null` once
 * every one is final, or when none is stored. The latest is picked by instant, not by text, so it
 * holds whatever precision or offset each timestamp is written with.
 */
const latestUnsettled = (places: CreatorFundPlace[], days: DayRange | null) =>
  places
    .map(place => storedFor(place, days))
    .filter((metrics): metrics is CycleMetrics => !!metrics && !metrics.final)
    .map(metrics => metrics.exported_at)
    .filter(exportedAt => !Number.isNaN(Date.parse(exportedAt)))
    .reduce<string | null>(
      (latest, exportedAt) =>
        latest === null || Date.parse(exportedAt) > Date.parse(latest) ? exportedAt : latest,
      null,
    );

/**
 * Each stat is the shown cycle's total: so far for the running cycle, the whole cycle for a closed
 * one. Absent until the export carries it.
 */
function PlaceStats({
  reading,
  closed,
  locale,
}: {
  reading: PlaceMetricsReading;
  closed: boolean;
  locale: string;
}) {
  const stat = (
    value: (values: PlaceStatValues) => number | null,
    format: (value: number) => string,
  ): MetricReading => {
    if (reading.status === 'loading') return reading;
    const read = value(reading.values);
    return { status: 'ready', value: read === null ? null : format(read) };
  };
  return (
    <div className={styles.stats}>
      <dl className={styles.statsList}>
        <MetricStat
          icon={<NewPlayersIcon />}
          label={t('earn.joined.my_places.metrics.new_players')}
          info={{
            name: t('earn.joined.my_places.metrics.new_players_info_label'),
            tooltip: closed
              ? t('earn.joined.my_places.metrics.new_players_info_closed')
              : t('earn.joined.my_places.metrics.new_players_info'),
          }}
          reading={stat(
            values => values.newPlayers,
            value => formatCount(value, locale),
          )}
        />
        <MetricStat
          icon={<RetentionIcon />}
          label={t('earn.joined.my_places.metrics.d3_retention')}
          info={{
            name: t('earn.joined.my_places.metrics.d3_retention_info_label'),
            tooltip: t('analytics.metrics.day_3_retention.tooltip'),
          }}
          reading={stat(
            values => values.d3Retention,
            value => formatRatio(value, locale),
          )}
        />
        <MetricStat
          icon={<PlaytimeIcon />}
          label={t('earn.joined.my_places.metrics.playtime')}
          info={{
            name: t('earn.joined.my_places.metrics.playtime_info_label'),
            tooltip: closed
              ? t('earn.joined.my_places.metrics.playtime_info_closed')
              : t('earn.joined.my_places.metrics.playtime_info'),
          }}
          reading={stat(
            values => values.playtimeSeconds,
            seconds => {
              const minutes = Math.round(seconds / SECONDS_PER_MINUTE);
              return t('earn.joined.my_places.metrics.minutes', {
                minutes,
                value: formatCount(minutes, locale),
              });
            },
          )}
        />
      </dl>
    </div>
  );
}

function PlaceEntry({
  place,
  scenesInWorld,
  children,
}: {
  place: CreatorFundPlace;
  scenesInWorld?: number;
  children?: React.ReactNode;
}) {
  const nameId = useId();
  return (
    <article
      className={styles.entry}
      aria-labelledby={nameId}
    >
      <img
        className={styles.thumbnail}
        src={place.image ?? undefined}
        alt=""
        width={206}
        height={116}
        loading="lazy"
      />
      <div className={styles.sceneData}>
        <div className={styles.nameBlock}>
          <h2
            className={styles.name}
            id={nameId}
            title={placeTitle(place)}
          >
            {placeTitle(place)}
          </h2>
          <span className={styles.where}>
            <MapPinIcon />
            <span
              className={styles.whereText}
              title={placeLocation(place, scenesInWorld)}
            >
              {placeLocation(place, scenesInWorld)}
            </span>
          </span>
        </div>
        <StatusChip {...chipOf(place)} />
      </div>
      {children}
    </article>
  );
}

function FirstSteps() {
  const { projects, status } = useSelector(state => state.workspace);
  if (status === 'idle' || status === 'loading') return <ListState kind="loading" />;
  return projects.length ? (
    <MyPlacesEmpty
      variant="unpublished"
      projects={projects}
    />
  ) : (
    <MyPlacesEmpty variant="no_scenes" />
  );
}

/** The user's places in the Creator Fund and how each performed in the selected cycle. */
export function MyPlacesTab() {
  const dispatch = useDispatch();
  const locale = useSelector(state => state.translation.locale);
  const cycles = useSelector(state => state.creatorFund.cycles);
  const myCycles = useSelector(selectors.getMyPlacesCycles);
  const defaultCycle = useSelector(selectors.getDefaultPlacesCycle);
  const sortedCycles = useSelector(selectors.getSortedCycles);
  const places = useSelector(state => state.creatorFund.places);
  const placeMetrics = useSelector(state => state.creatorFund.placeMetrics);
  const [chosen, setChosen] = useState<number | null>(null);
  const sentenceId = useId();
  const selected = chosen ?? defaultCycle?.id ?? null;
  const preLaunch = selected === null && sortedCycles.some(cycle => cycle.status === 'upcoming');
  const [placesLoaded, setPlacesLoaded] = useState(() => places.status === 'succeeded');
  const [metricsLoaded, setMetricsLoaded] = useState(() => placeMetrics.status === 'succeeded');
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    if (cycles.status === 'idle') void dispatch(actions.fetchCycles());
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadPlaces = useCallback(() => {
    if (selected === null && !preLaunch) return;
    void dispatch(actions.fetchPlaces(selected ?? undefined)).then(
      () => mounted.current && setPlacesLoaded(true),
    );
  }, [dispatch, selected, preLaunch]);
  useEffect(loadPlaces, [loadPlaces]);

  const retryPlaces = () => {
    setPlacesLoaded(false);
    loadPlaces();
  };

  const placesFailed = placesLoaded && places.status === 'failed';
  const shown =
    placesLoaded &&
    !placesFailed &&
    places.data &&
    (preLaunch || places.data.cycle?.id === selected)
      ? places.data
      : null;

  const runningCycle = shown?.cycle?.status === 'running' ? shown.cycle : null;
  const running = !!runningCycle;
  const closed = shown?.cycle?.status === 'closed';
  const shownCycle = shown?.cycle ?? null;
  const shownDays = useMemo(() => shownCycle && cycleDayRange(shownCycle), [shownCycle]);
  const cycleDays = running ? shownDays : null;
  const storedUpdate = closed && shown ? latestUnsettled(shown.places, shownDays) : null;

  useEffect(() => {
    if (!cycleDays || !shown?.places.length) return;
    void dispatch(actions.fetchPlaceMetrics({ places: shown.places, range: cycleDays })).then(
      () => mounted.current && setMetricsLoaded(true),
    );
  }, [cycleDays, shown, dispatch]);

  const cachedMetrics = placeMetrics.data;
  const metricsCoverShown =
    !!shown &&
    !!cachedMetrics &&
    cachedMetrics.range.from === cycleDays?.from &&
    cachedMetrics.range.to === cycleDays.to &&
    shown.places.every(place => place.id in cachedMetrics.byPlaceId);
  const metricsFailed = metricsLoaded && placeMetrics.status === 'failed';
  const metricsPending = !metricsLoaded || (!metricsFailed && !metricsCoverShown);
  const metrics = running && !metricsPending && !metricsFailed ? placeMetrics.data : null;

  const readingFor = (place: CreatorFundPlace): PlaceMetricsReading => {
    if (closed) return { status: 'ready', values: storedValues(storedFor(place, shownDays)) };
    if (metricsPending) return { status: 'loading' };
    return { status: 'ready', values: rangeValues(metrics?.byPlaceId[place.id]) };
  };

  /** The running cycle's export time, or the day a closed cycle's unsettled totals were summed. */
  let lastUpdate: string | null = null;
  if (running && !!shown?.places.length && metrics) {
    lastUpdate = formatTime(metrics.exported_at, locale);
  } else if (storedUpdate) {
    lastUpdate = formatDate(storedUpdate, locale);
  }

  const sceneCounts = useWorldSceneCounts(shown?.places ?? []);

  const options = useMemo(
    () =>
      myCycles.length
        ? myCycles.map(cycle => ({
            value: String(cycle.id),
            label:
              cycle.status === 'running'
                ? t('earn.joined.filter.current_cycle')
                : formatCycleLabel(cycle, locale),
          }))
        : [{ value: NO_CYCLE, label: t('earn.joined.filter.current_cycle') }],
    [myCycles, locale],
  );

  const hasClosedCycle = sortedCycles.some(cycle => cycle.status === 'closed');
  const firstSteps =
    (cycles.status === 'succeeded' && selected === null && !preLaunch) ||
    (!!shown && shown.places.length === 0 && shown.cycle?.status !== 'closed');

  let body: React.ReactNode;
  if (cycles.status === 'failed') {
    body = (
      <ListState
        kind="error"
        message={t('earn.joined.my_places.error')}
        onRetry={() => void dispatch(actions.fetchCycles())}
      />
    );
  } else if (firstSteps) {
    body = <FirstSteps />;
  } else if (!shown) {
    body = placesFailed ? (
      <ListState
        kind="error"
        message={t('earn.joined.my_places.error')}
        onRetry={retryPlaces}
      />
    ) : (
      <ListState kind="loading" />
    );
  } else if (shown.places.length === 0) {
    body = (
      <ListState
        kind="empty"
        message={t('earn.joined.my_places.empty_closed_cycle')}
      />
    );
  } else {
    body = (
      <div className={styles.list}>
        {inProgramFirst(shown.places).map(place => (
          <PlaceEntry
            key={place.id}
            place={place}
            scenesInWorld={sceneCounts[place.world_name ?? '']}
          >
            {(running || closed) && hasStats(place) && (
              <PlaceStats
                reading={readingFor(place)}
                closed={closed}
                locale={locale}
              />
            )}
          </PlaceEntry>
        ))}
      </div>
    );
  }

  return (
    <div className={styles.panel}>
      {(!firstSteps || hasClosedCycle) && (
        <div
          className={parts.filterBar}
          role="toolbar"
          aria-labelledby={sentenceId}
        >
          <p
            className={parts.filterSentence}
            id={sentenceId}
          >
            {t('earn.joined.my_places.sentence')}
          </p>
          <div className={parts.filterGroup}>
            {lastUpdate && (
              <span className={parts.filterNote}>
                {t('earn.joined.my_places.last_update', { time: lastUpdate })}
              </span>
            )}
            {cycles.status === 'succeeded' && (
              <CycleSelect
                value={selected === null ? NO_CYCLE : String(selected)}
                options={options}
                onChange={value => {
                  if (value === NO_CYCLE) return;
                  void analytics.track('Creator Fund Cycle Changed', {
                    tab: 'my_places',
                    cycle_id: Number(value),
                  });
                  setChosen(Number(value));
                }}
              />
            )}
          </div>
        </div>
      )}
      {body}
    </div>
  );
}
