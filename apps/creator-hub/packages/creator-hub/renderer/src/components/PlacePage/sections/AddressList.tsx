import { useState, type ReactNode } from 'react';
import Alert from '/@/atoms/Alert';
import Button from '/@/atoms/Button';
import { AddIcon } from '/@/atoms/icons-material';

import { useAuth } from '/@/hooks/useAuth';

import { AccessRow } from '../../LandDetailPage/access/AccessRow';
import { AddButton, AddRow, Rows } from '../../LandDetailPage/access/access.styled';
import { RecipientField, type Recipient } from '../../ManagePage/RecipientField';
import { useSceneAction } from '../useSceneData';
import styles from './sections.module.css';

export type AddressEntry = {
  address: string;
  /** The server's name for the account, for the remove button's label. */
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

/** A list of accounts with an add field (an address or a NAME) and a remove button on each: admins, bans, presenters. */
export function AddressList({
  label,
  entries,
  empty,
  addLabel,
  removeLabel,
  onAdd,
  onRemove,
}: Props) {
  const { wallet = '' } = useAuth();
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [round, setRound] = useState(0);
  const { busy, error, run } = useSceneAction();

  const add = async () => {
    if (!onAdd || !recipient) return;
    if (await run(() => onAdd(recipient.address.toLowerCase()))) {
      setRecipient(null);
      setRound(value => value + 1);
    }
  };

  return (
    <div className={styles.addressList}>
      {onAdd && (
        <AddRow>
          <RecipientField
            key={round}
            purpose="add"
            self={wallet}
            onResolved={setRecipient}
            action={
              <AddButton>
                <Button
                  size="sm"
                  className="hub-button hub-button--primary"
                  startIcon={<AddIcon />}
                  disabled={busy || !recipient}
                  onClick={() => void add()}
                >
                  {addLabel}
                </Button>
              </AddButton>
            }
          />
        </AddRow>
      )}
      {error && <Alert severity="error">{error}</Alert>}
      {entries.length === 0 ? (
        <p className={styles.muted}>{empty}</p>
      ) : (
        <Rows aria-label={label}>
          {entries.map(entry => (
            <AccessRow
              key={entry.address}
              address={entry.address}
              note={entry.detail}
              removeLabel={removeLabel(entry)}
              removeDisabled={busy}
              onRemove={
                onRemove && entry.removable
                  ? () => void run(() => onRemove(entry.address))
                  : undefined
              }
            />
          ))}
        </Rows>
      )}
    </div>
  );
}
