import { useState, type FormEvent } from 'react';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import ProgressBar from '/@/atoms/ProgressBar';
import { Tab, Tabs } from '/@/atoms/Tabs';
import TextField from '/@/atoms/TextField';

import type { Place } from '/@/lib/places';
import { sceneStorage, type StorageValue } from '/@/lib/sceneTools';
import { t } from '/@/modules/store/translation/utils';

import { useSceneAction, useSceneData } from '../useSceneData';
import { shortAddress } from '../../LandDetailPage/access/useDisplayName';
import { Card, DataState, Section } from './Section';
import tabStyles from '../../DetailTabs/DetailTabs.module.css';
import styles from './sections.module.css';

type StorageTab = 'scene' | 'players' | 'env';

const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(0, Math.round(bytes / 1024))} KB`;

const preview = (value: unknown) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
};

function download(name: string, values: StorageValue[]) {
  const blob = new Blob([JSON.stringify(values, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function ValueRows({
  values,
  onDelete,
}: {
  values: StorageValue[];
  onDelete?: (key: string) => Promise<unknown>;
}) {
  const { busy, error, run } = useSceneAction();
  if (values.length === 0) return <p className={styles.muted}>{t('place.storage.no_values')}</p>;
  return (
    <>
      {error && <Alert severity="error">{error}</Alert>}
      <ul className={styles.rows}>
        {values.map(value => (
          <li
            key={value.key}
            className={styles.row}
          >
            <div className={styles.rowMain}>
              <span className={styles.rowName}>{value.key}</span>
              <code className={styles.mono}>{preview(value.value)}</code>
            </div>
            {onDelete && (
              <Button
                variant="outline"
                tone="danger"
                size="sm"
                disabled={busy}
                aria-label={t('place.storage.delete_value', { key: value.key })}
                onClick={() => run(() => onDelete(value.key))}
              >
                {t('place.storage.delete')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

function SceneValues({ place }: { place: Place }) {
  const { state, reload } = useSceneData(() => sceneStorage.values(place), [place.key]);
  return (
    <DataState
      state={state}
      onRetry={reload}
    >
      {values => (
        <>
          <div className={styles.buttons}>
            <Button
              variant="outline"
              tone="neutral"
              size="sm"
              disabled={values.length === 0}
              onClick={() => download(`${place.name}-scene-values.json`, values)}
            >
              {t('place.storage.export')}
            </Button>
          </div>
          <ValueRows
            values={values}
            onDelete={async key => {
              await sceneStorage.deleteValue(place, key);
              await reload();
            }}
          />
        </>
      )}
    </DataState>
  );
}

function PlayerValues({ place, address }: { place: Place; address: string }) {
  const { state, reload } = useSceneData(
    () => sceneStorage.playerValues(place, address),
    [place.key, address],
  );
  return (
    <DataState
      state={state}
      onRetry={reload}
    >
      {values => <ValueRows values={values} />}
    </DataState>
  );
}

function Players({ place }: { place: Place }) {
  const { state, reload } = useSceneData(() => sceneStorage.players(place), [place.key]);
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <DataState
      state={state}
      onRetry={reload}
    >
      {players =>
        players.length === 0 ? (
          <p className={styles.muted}>{t('place.storage.no_players')}</p>
        ) : (
          <div className={styles.split}>
            <Tabs
              orientation="vertical"
              className={styles.players}
              value={selected ?? ''}
              onChange={setSelected}
              aria-label={t('place.storage.players')}
            >
              {players.map(address => (
                <Tab
                  key={address}
                  value={address}
                  label={shortAddress(address)}
                  className={styles.player}
                />
              ))}
            </Tabs>
            <div>
              {selected ? (
                <PlayerValues
                  place={place}
                  address={selected}
                />
              ) : (
                <p className={styles.muted}>{t('place.storage.pick_player')}</p>
              )}
            </div>
          </div>
        )
      }
    </DataState>
  );
}

function Environment({ place }: { place: Place }) {
  const { state, reload } = useSceneData(() => sceneStorage.envKeys(place), [place.key]);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const { busy, error, run } = useSceneAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const name = key.trim();
    if (!name || !value) return;
    if (await run(() => sceneStorage.putEnv(place, name, value))) {
      setKey('');
      setValue('');
      await reload();
    }
  };

  return (
    <>
      <Alert severity="info">{t('place.storage.env_hidden')}</Alert>
      <form
        className={styles.addForm}
        onSubmit={submit}
      >
        <TextField
          aria-label={t('place.storage.env_key')}
          placeholder={t('place.storage.env_key')}
          value={key}
          onChange={event => setKey(event.target.value)}
        />
        <TextField
          aria-label={t('place.storage.env_value')}
          placeholder={t('place.storage.env_value')}
          type="password"
          autoComplete="off"
          value={value}
          onChange={event => setValue(event.target.value)}
        />
        <Button
          type="submit"
          disabled={busy || !key.trim() || !value}
        >
          {t('place.storage.env_set')}
        </Button>
      </form>
      {error && <Alert severity="error">{error}</Alert>}
      <DataState
        state={state}
        onRetry={reload}
      >
        {keys =>
          keys.length === 0 ? (
            <p className={styles.muted}>{t('place.storage.no_env')}</p>
          ) : (
            <ul className={styles.rows}>
              {keys.map(name => (
                <li
                  key={name}
                  className={styles.row}
                >
                  <div className={styles.rowMain}>
                    <span className={styles.rowName}>{name}</span>
                    <span className={styles.muted}>{t('place.storage.env_set_value')}</span>
                  </div>
                  <div className={styles.buttons}>
                    <Button
                      variant="outline"
                      tone="neutral"
                      size="sm"
                      onClick={() => setKey(name)}
                    >
                      {t('place.storage.replace')}
                    </Button>
                    <Button
                      variant="outline"
                      tone="danger"
                      size="sm"
                      disabled={busy}
                      aria-label={t('place.storage.delete_value', { key: name })}
                      onClick={() =>
                        run(() => sceneStorage.deleteEnv(place, name)).then(ok => {
                          if (ok) void reload();
                        })
                      }
                    >
                      {t('place.storage.delete')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )
        }
      </DataState>
    </>
  );
}

function Usage({ place }: { place: Place }) {
  const { state, reload } = useSceneData(() => sceneStorage.usage(place), [place.key]);
  return (
    <DataState
      state={state}
      onRetry={reload}
    >
      {usage => {
        const pct = usage.maxTotalSizeBytes ? (usage.usedBytes / usage.maxTotalSizeBytes) * 100 : 0;
        return (
          <div className={styles.usage}>
            <span id="storage-usage-label">
              {t('place.storage.usage', {
                used: formatBytes(usage.usedBytes),
                max: formatBytes(usage.maxTotalSizeBytes),
              })}
            </span>
            <ProgressBar
              value={pct}
              danger={pct >= 90}
              aria-labelledby="storage-usage-label"
            />
          </div>
        );
      }}
    </DataState>
  );
}

export function StorageSection({ place }: { place: Place }) {
  const [tab, setTab] = useState<StorageTab>('scene');
  return (
    <Section
      title={t('place.storage.title')}
      description={t('place.storage.description')}
    >
      <Card>
        <Usage place={place} />
      </Card>
      <Tabs
        className={tabStyles.bar}
        value={tab}
        onChange={value => setTab(value as StorageTab)}
      >
        <Tab
          className={tabStyles.tab}
          value="scene"
          label={t('place.storage.tabs.scene')}
        />
        <Tab
          className={tabStyles.tab}
          value="players"
          label={t('place.storage.tabs.players')}
        />
        <Tab
          className={tabStyles.tab}
          value="env"
          label={t('place.storage.tabs.env')}
        />
      </Tabs>
      <div className={styles.tabPanel}>
        {tab === 'scene' && <SceneValues place={place} />}
        {tab === 'players' && <Players place={place} />}
        {tab === 'env' && <Environment place={place} />}
      </div>
    </Section>
  );
}
