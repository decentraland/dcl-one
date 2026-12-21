import { useState, type FormEvent, type ReactNode } from 'react';
import { isAddress } from 'viem';
import Button from '/@/atoms/Button';
import TextField from '/@/atoms/TextField';

import { t } from '/@/modules/store/translation/utils';

import { useSceneAction } from '../useSceneData';
import { Notice, shortAddress } from './Section';
import styles from './sections.module.css';

export type AddressEntry = {
  address: string;
  name?: string;
  detail?: ReactNode;
  /** The server lists some entries that cannot be removed here, such as the owner among admins. */
  removable: boolean;
};

type Props = {
  label: string;
  entries: AddressEntry[];
  empty: string;
  addLabel: string;
  removeLabel: (entry: AddressEntry) => string;
  /** Without these, the list is read-only. */
  onAdd?: (address: string) => Promise<unknown>;
  onRemove?: (address: string) => Promise<unknown>;
};

/** A list of wallets with an add field and a remove button on each: admins, bans, presenters. */
export function AddressList({
  label,
  entries,
  empty,
  addLabel,
  removeLabel,
  onAdd,
  onRemove,
}: Props) {
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const { busy, error, run } = useSceneAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const address = value.trim().toLowerCase();
    if (!isAddress(address, { strict: false })) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (onAdd && (await run(() => onAdd(address)))) setValue('');
  };

  return (
    <div className={styles.addressList}>
      {onAdd && (
        <form
          className={styles.addForm}
          onSubmit={submit}
        >
          <TextField
            aria-label={label}
            placeholder={t('place.address_placeholder')}
            value={value}
            error={invalid}
            helperText={invalid ? t('place.address_invalid') : undefined}
            onChange={event => setValue(event.target.value)}
            fullWidth
          />
          <Button
            type="submit"
            disabled={busy || !value.trim()}
          >
            {addLabel}
          </Button>
        </form>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {entries.length === 0 ? (
        <p className={styles.muted}>{empty}</p>
      ) : (
        <ul
          className={styles.rows}
          aria-label={label}
        >
          {entries.map(entry => (
            <li
              key={entry.address}
              className={styles.row}
            >
              <div className={styles.rowMain}>
                <span className={styles.rowName}>{entry.name || shortAddress(entry.address)}</span>
                <span className={styles.mono}>{entry.address}</span>
                {entry.detail && <span className={styles.muted}>{entry.detail}</span>}
              </div>
              {onRemove && entry.removable && (
                <Button
                  variant="outline"
                  tone="neutral"
                  size="sm"
                  disabled={busy}
                  aria-label={removeLabel(entry)}
                  onClick={() => run(() => onRemove(entry.address))}
                >
                  {t('place.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
