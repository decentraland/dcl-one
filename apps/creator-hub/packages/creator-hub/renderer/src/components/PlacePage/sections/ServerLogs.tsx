import { useCallback, useEffect, useMemo, useState } from 'react';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import { Select, SelectOption } from '/@/atoms/Select';
import TextField from '/@/atoms/TextField';

import { cx } from '/@/lib/cx';
import type { Place } from '/@/lib/places';
import { fetchLogs, tailLogs, type LogEntry, type LogLevel } from '/@/lib/sceneInsights';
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
  const filters = useMemo(
    () => ({ level: level === 'all' ? undefined : level, q: query }),
    [level, query],
  );

  useEffect(() => {
    const timer = setTimeout(() => setQuery(searchOf(search)), 400);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const page = await fetchLogs(place, filters);
      setState({ status: 'ready', data: page.logs });
      setCursor(page.nextCursor);
    } catch (error) {
      setState(toFailure(error));
    }
  }, [place.world, place.base.x, place.base.y, filters]);

  useEffect(() => {
    void load();
  }, [load]);

  const older = async () => {
    if (!cursor || state.status !== 'ready') return;
    try {
      const page = await fetchLogs(place, { ...filters, cursor });
      setState({ status: 'ready', data: [...state.data, ...page.logs].slice(0, MAX_LINES) });
      setCursor(page.nextCursor);
    } catch (error) {
      setState(toFailure(error));
    }
  };

  useEffect(() => {
    if (!live) return;
    const controller = new AbortController();
    setTailError(null);
    tailLogs(
      place,
      filters,
      entry =>
        setState(current =>
          current.status === 'ready'
            ? { status: 'ready', data: [entry, ...current.data].slice(0, MAX_LINES) }
            : current,
        ),
      controller.signal,
    )
      .then(() => setLive(false))
      .catch(error => {
        if (controller.signal.aborted) return;
        setTailError(error instanceof Error ? error.message : String(error));
        setLive(false);
      });
    return () => controller.abort();
  }, [live, place.world, place.base.x, place.base.y, filters]);

  const lines = state.status === 'ready' ? state.data : [];
  const errorsToday = lines.filter(
    line => line.level === 'error' && isToday(line.timestamp),
  ).length;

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
              value: state.status === 'ready' ? errorsToday : '–',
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
        onRetry={load}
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
                {entries.map(entry => (
                  <li
                    key={entry.id}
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
              {cursor && (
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
