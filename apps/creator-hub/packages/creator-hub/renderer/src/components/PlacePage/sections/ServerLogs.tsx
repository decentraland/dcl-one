import { useEffect, useMemo, useRef, useState } from 'react';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import { Select, SelectOption } from '/@/atoms/Select';
import TextField from '/@/atoms/TextField';

import { cx } from '/@/lib/cx';
import type { Place } from '/@/lib/places';
import {
  countErrorsSince,
  fetchLogs,
  tailLogs,
  type LogEntry,
  type LogLevel,
} from '/@/lib/sceneInsights';
import { t } from '/@/modules/store/translation/utils';

import { toFailure, type SceneDataState } from '../useSceneData';
import { StatsRow } from '../Analytics/StatsRow';
import { Card, DataState, Section } from './Section';
import styles from './sections.module.css';

type Level = LogLevel | 'all';
const LEVELS: Level[] = ['all', 'error', 'warn', 'info', 'debug'];
const MAX_LINES = 1000;

const time = (timestamp: string) =>
  new Date(timestamp).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

const isToday = (timestamp: string) =>
  new Date(timestamp).toDateString() === new Date().toDateString();

const startOfToday = () => {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return day;
};

/** Today's error lines on the server; `null` while counting or when the count failed. */
type ErrorCount = { count: number; capped: boolean } | null;

/** `newer` then `older`, each line once (by id), at most `MAX_LINES`. */
export function mergeLines(newer: LogEntry[], older: LogEntry[]): LogEntry[] {
  const seen = new Set<string>();
  const merged: LogEntry[] = [];
  for (const line of [...newer, ...older]) {
    // A line without an event id comes with an empty one; those are all kept.
    if (line.id) {
      if (seen.has(line.id)) continue;
      seen.add(line.id);
    }
    merged.push(line);
  }
  return merged.slice(0, MAX_LINES);
}

/** A search shorter than three characters is not sent: the server refuses it. */
const searchOf = (text: string) => (text.trim().length >= 3 ? text.trim() : undefined);

export function ServerLogsSection({ place }: { place: Place }) {
  const [level, setLevel] = useState<Level>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState<string | undefined>(undefined);
  const [state, setState] = useState<SceneDataState<LogEntry[]>>({ status: 'loading' });
  const [cursor, setCursor] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [tailError, setTailError] = useState<string | null>(null);
  /** A failed "Older" page: the lines already shown stay. */
  const [olderError, setOlderError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [errorsToday, setErrorsToday] = useState<ErrorCount>(null);
  const filters = useMemo(
    () => ({ level: level === 'all' ? undefined : level, q: query }),
    [level, query],
  );

  useEffect(() => {
    const timer = setTimeout(() => setQuery(searchOf(search)), 400);
    return () => clearTimeout(timer);
  }, [search]);

  const lines = state.status === 'ready' ? state.data : [];

  /** The request the lines belong to: a new filter aborts the one before, and its "Older" pages. */
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setState({ status: 'loading' });
    setCursor(null);
    setOlderError(null);
    fetchLogs(place, filters, controller.signal)
      .then(page => {
        if (controller.signal.aborted) return;
        setState({ status: 'ready', data: page.logs });
        setCursor(page.nextCursor);
      })
      .catch(error => {
        if (!controller.signal.aborted) setState(toFailure(error));
      });
    return () => controller.abort();
  }, [place.world, place.base.x, place.base.y, filters, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    setErrorsToday(null);
    countErrorsSince(place, startOfToday(), controller.signal)
      .then(count => {
        if (!controller.signal.aborted) setErrorsToday(count);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [place.world, place.base.x, place.base.y, attempt]);

  const older = async () => {
    const controller = request.current;
    if (!cursor || !controller || lines.length >= MAX_LINES) return;
    setOlderError(null);
    try {
      const page = await fetchLogs(place, { ...filters, cursor }, controller.signal);
      if (controller.signal.aborted) return;
      setState(current =>
        current.status === 'ready'
          ? { status: 'ready', data: mergeLines(current.data, page.logs) }
          : current,
      );
      setCursor(page.nextCursor);
    } catch (error) {
      if (!controller.signal.aborted) {
        setOlderError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  useEffect(() => {
    if (!live) return;
    const controller = new AbortController();
    setTailError(null);
    tailLogs(
      place,
      filters,
      entry => {
        // The tail sees every error line only while no search narrows it.
        if (entry.level === 'error' && !filters.q && isToday(entry.timestamp)) {
          setErrorsToday(current => current && { ...current, count: current.count + 1 });
        }
        setState(current =>
          current.status === 'ready'
            ? { status: 'ready', data: mergeLines([entry], current.data) }
            : current,
        );
      },
      controller.signal,
    )
      .then(() => setLive(false))
      .catch(error => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        setTailError(message || t('place.logs.tail_failed'));
        setLive(false);
      });
    return () => controller.abort();
  }, [live, place.world, place.base.x, place.base.y, filters]);

  return (
    <Section
      title={t('place.logs.title')}
      description={t('place.logs.description')}
    >
      <Card>
        <StatsRow
          stats={[
            {
              label: t('place.logs.status'),
              tooltip: t('place.logs.status_tip'),
              value: live
                ? t('place.logs.following')
                : lines[0]
                  ? t('place.logs.last_line', { time: time(lines[0].timestamp) })
                  : t('place.logs.no_lines'),
            },
            {
              label: t('place.logs.errors_today'),
              tooltip: t('place.logs.errors_today_tip'),
              value: errorsToday
                ? errorsToday.capped
                  ? `${errorsToday.count.toLocaleString('en-US')}+`
                  : errorsToday.count.toLocaleString('en-US')
                : '–',
            },
          ]}
        />
      </Card>
      <div className={styles.toolbar}>
        <Select
          aria-label={t('place.logs.level')}
          value={level}
          onChange={value => setLevel(value as Level)}
        >
          {LEVELS.map(value => (
            <SelectOption
              key={value}
              value={value}
            >
              {t(`place.logs.levels.${value}`)}
            </SelectOption>
          ))}
        </Select>
        <TextField
          aria-label={t('place.logs.search')}
          placeholder={t('place.logs.search')}
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        <Button
          variant={live ? 'primary' : 'outline'}
          tone={live ? undefined : 'neutral'}
          aria-pressed={live}
          disabled={state.status !== 'ready'}
          onClick={() => setLive(!live)}
        >
          {live ? t('place.logs.stop_live') : t('place.logs.live')}
        </Button>
      </div>
      {tailError && <Alert severity="error">{tailError}</Alert>}
      <DataState
        state={state}
        onRetry={() => setAttempt(value => value + 1)}
      >
        {entries =>
          entries.length === 0 ? (
            <p className={styles.muted}>{t('place.logs.empty')}</p>
          ) : (
            <>
              <ol
                className={styles.logs}
                aria-label={t('place.logs.title')}
                aria-live={live ? 'polite' : undefined}
              >
                {entries.map((entry, index) => (
                  <li
                    key={entry.id || `${entry.timestamp}#${index}`}
                    className={cx(styles.logLine)}
                    data-level={entry.level}
                  >
                    <span className={styles.logTime}>{time(entry.timestamp)}</span>
                    <span className={styles.logLevel}>{entry.level}</span>
                    <span className={styles.logMessage}>
                      {entry.message}
                      {entry.truncated && ` ${t('place.logs.truncated')}`}
                    </span>
                  </li>
                ))}
              </ol>
              {olderError && (
                <Alert severity="error">
                  {t('place.logs.older_failed', { reason: olderError })}
                </Alert>
              )}
              {cursor && lines.length < MAX_LINES && (
                <Button
                  variant="text"
                  onClick={older}
                >
                  {t('place.logs.older')}
                </Button>
              )}
            </>
          )
        }
      </DataState>
    </Section>
  );
}
