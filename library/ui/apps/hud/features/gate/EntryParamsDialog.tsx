
import { openPopup, ModalShell } from '../../design'
import { acceptedEntryParams } from '@hud-host'
import styles from './EntryParamsDialog.module.css'
import { Button } from '@dcl/one-ui'

export function openEntryParamsDialog(unrecognised: string[]): () => void {
  return openPopup((close) => (
    <ModalShell
      title="Unrecognised link parameters"
      role="alertdialog"
      ariaLabel="Unrecognised link parameters"
      width={560}
      onClose={close}
      actionsAlign="center"
      actions={
        <Button appearance="hud" variant="primary" onClick={close}>
          OK
        </Button>
      }
    >
      <p className={styles.lead}>
        This link carries {unrecognised.length > 1 ? 'parameters' : 'a parameter'} the Explorer does not
        recognise, so {unrecognised.length > 1 ? 'they were' : 'it was'} ignored:
      </p>
      <ul className={styles.ignored}>
        {unrecognised.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
      <p className={styles.lead}>The parameters a link can carry:</p>
      <dl className={styles.accepted}>
        {acceptedEntryParams().map((p) => (
          <div key={p.name}>
            <dt>
              <span className={styles.name}>{p.name}</span>
            </dt>
            <dd>{p.doc}</dd>
          </div>
        ))}
      </dl>
    </ModalShell>
  ))
}
