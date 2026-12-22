import { useState } from 'react';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import TextField from '/@/atoms/TextField';

import { misc } from '#preload';
import { useSnackbar } from '/@/hooks/useSnackbar';
import type { Place } from '/@/lib/places';
import {
  presenters,
  sceneScreens,
  streamAccess,
  type SceneTarget,
  type StoredScreen,
  type StreamAccess,
} from '/@/lib/sceneTools';
import { t } from '/@/modules/store/translation/utils';

import { useSceneAction, useSceneData } from '../useSceneData';
import { AddressList } from './AddressList';
import { Card, DataState, Section } from './Section';
import styles from './sections.module.css';

type Props = { place: Place; refresh: () => Promise<SceneTarget | null> };

const formatDate = (ms: number) =>
  new Date(ms).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [shown, setShown] = useState(!secret);
  const { pushGeneric } = useSnackbar();
  const copy = () => {
    void misc.copyToClipboard(value);
    pushGeneric('success', t('place.live.copied', { label }));
  };
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <div className={styles.fieldValue}>
        <code className={styles.mono}>{shown ? value : '•'.repeat(24)}</code>
        {secret && (
          <Button
            variant="text"
            size="sm"
            onClick={() => setShown(!shown)}
          >
            {shown ? t('place.live.hide') : t('place.live.show')}
          </Button>
        )}
        <Button
          variant="text"
          size="sm"
          aria-label={t('place.live.copy', { label })}
          onClick={copy}
        >
          {t('place.live.copy_short')}
        </Button>
      </div>
    </div>
  );
}

function StreamKey({ place, refresh, onChange }: Props & { onChange: () => void }) {
  const { state, reload } = useSceneData(() => streamAccess.get(place, refresh), [place.entityId]);
  const { busy, error, run } = useSceneAction();
  const change = (action: () => Promise<unknown>) =>
    run(action).then(ok => {
      if (!ok) return;
      void reload();
      onChange();
    });

  return (
    <Card title={t('place.live.stream_key')}>
      <DataState
        state={state}
        onRetry={reload}
      >
        {(access: StreamAccess | null) =>
          access ? (
            <>
              <p className={styles.muted}>
                {access.ends_at > Date.now()
                  ? t('place.live.key_active', { date: formatDate(access.ends_at) })
                  : t('place.live.key_expired', { date: formatDate(access.ends_at) })}
              </p>
              <CopyField
                label={t('place.live.server')}
                value={access.streaming_url}
              />
              <CopyField
                label={t('place.live.key')}
                value={access.streaming_key}
                secret
              />
              <div className={styles.buttons}>
                <Button
                  variant="outline"
                  tone="neutral"
                  disabled={busy}
                  onClick={() => change(() => streamAccess.reset(place, refresh))}
                >
                  {t('place.live.new_key')}
                </Button>
                <Button
                  variant="outline"
                  tone="danger"
                  disabled={busy}
                  onClick={() => change(() => streamAccess.revoke(place, refresh))}
                >
                  {t('place.live.revoke')}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className={styles.muted}>{t('place.live.no_key')}</p>
              <Button
                disabled={busy}
                onClick={() => change(() => streamAccess.create(place, refresh))}
              >
                {t('place.live.create_key')}
              </Button>
            </>
          )
        }
      </DataState>
      {error && <Alert severity="error">{error}</Alert>}
    </Card>
  );
}

function ScreenRow({
  screen,
  onSave,
}: {
  screen: StoredScreen;
  onSave: (src: string) => Promise<unknown>;
}) {
  const [src, setSrc] = useState(screen.src);
  const { busy, error, run } = useSceneAction();
  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <TextField
          aria-label={t('place.live.screen_url', { entity: screen.entity })}
          label={t('place.live.screen_url', { entity: screen.entity })}
          value={src}
          onChange={event => setSrc(event.target.value)}
          fullWidth
        />
        {error && <Alert severity="error">{error}</Alert>}
      </div>
      <Button
        variant="outline"
        tone="neutral"
        size="sm"
        disabled={busy || src === screen.src}
        onClick={() => run(() => onSave(src.trim()))}
      >
        {t('place.save')}
      </Button>
    </li>
  );
}

function Screens({ place, refresh }: Props) {
  const { state, reload } = useSceneData(() => sceneScreens.list(place, refresh), [place.entityId]);
  return (
    <Card title={t('place.live.screens')}>
      <DataState
        state={state}
        onRetry={reload}
      >
        {screens =>
          screens.length === 0 ? (
            <p className={styles.muted}>{t('place.live.no_screens')}</p>
          ) : (
            <ul className={styles.rows}>
              {screens.map(screen => (
                <ScreenRow
                  key={screen.entity}
                  screen={screen}
                  onSave={async src => {
                    await sceneScreens.put(place, { ...screen, src }, refresh);
                    await reload();
                  }}
                />
              ))}
            </ul>
          )
        }
      </DataState>
    </Card>
  );
}

function Presenters({ place, refresh, keyVersion }: Props & { keyVersion: number }) {
  const { state, reload } = useSceneData(
    () => presenters.list(place, refresh),
    [place.entityId, keyVersion],
  );
  return (
    <Card title={t('place.live.presenters')}>
      <DataState
        state={state}
        onRetry={reload}
      >
        {list =>
          list === null ? (
            <p className={styles.muted}>{t('place.live.presenters_need_key')}</p>
          ) : (
            <AddressList
              label={t('place.live.presenters')}
              entries={list.map(address => ({ address, removable: true }))}
              empty={t('place.live.no_presenters')}
              addLabel={t('place.live.add_presenter')}
              removeLabel={entry => t('place.live.remove_presenter', { name: entry.address })}
              onAdd={async address => {
                await presenters.add(place, address, refresh);
                await reload();
              }}
              onRemove={async address => {
                await presenters.remove(place, address, refresh);
                await reload();
              }}
            />
          )
        }
      </DataState>
    </Card>
  );
}

export function LiveSection(props: Props) {
  // Presenters need a stream key, so its card reads again when the key changes.
  const [keyVersion, setKeyVersion] = useState(0);
  return (
    <Section
      title={t('place.live.title')}
      description={t('place.live.description')}
    >
      <StreamKey
        {...props}
        onChange={() => setKeyVersion(version => version + 1)}
      />
      <Screens {...props} />
      <Presenters
        {...props}
        keyVersion={keyVersion}
      />
      <Alert severity="info">{t('place.live.in_world')}</Alert>
    </Section>
  );
}
