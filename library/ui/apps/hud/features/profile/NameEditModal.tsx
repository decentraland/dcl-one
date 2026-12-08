
import { useEffect, useRef, useState } from 'react'
import { ModalShell, Select, Tabs, TextInput, openPopup, type TabItem } from '../../design'
import { useSession } from '../session/SessionContext'
import { splitName } from '@explorer-core/lib/identity'
import { track } from '@explorer-core/lib/analytics'
import { NAME_MAX, isValidName } from '@explorer-core/features/profile/profileFields'
import { addressSuffix } from '@explorer-core/engine/profileEdit'
import styles from './NameEditModal.module.css'
import { siteUrl } from '@hud-host'
import { Button } from '@dcl/one-ui'

const NAMES_URL = siteUrl('/marketplace/names/claim')

type Tab = 'unique' | 'custom'
const NAME_TABS: TabItem<Tab>[] = [
  { id: 'unique', label: 'UNIQUE NAME' },
  { id: 'custom', label: 'NON-UNIQUE USERNAME' }
]

export function NameEditModal({ onClose }: { onClose: () => void }): React.JSX.Element | null {
  const session = useSession()
  const { ownedNames, saving, saveError, save, dismissSaveError } = session.profile
  const profile = session.profile.data
  const editorAddress = useRef(profile?.address.toLowerCase())
  const accountChanged = profile != null && profile.address.toLowerCase() !== editorAddress.current
  const currentName = profile?.name ?? ''
  const { base } = splitName(currentName)
  // Derived from the address rather than read off the current name, which carries no suffix at all
  // while a NAME is claimed.
  const suffix = addressSuffix(profile?.address ?? '')
  const claimed = profile?.hasClaimedName === true

  const hasNames = ownedNames.length > 0
  const [tab, setTab] = useState<Tab>(() => (claimed && hasNames ? 'unique' : 'custom'))
  const [picked, setPicked] = useState(() => (claimed ? currentName : (ownedNames[0] ?? '')))
  const hadNames = useRef(hasNames)
  useEffect(() => {
    if (hadNames.current || !hasNames) return
    hadNames.current = true
    if (claimed) setTab('unique')
    setPicked((p) => (p === '' ? ownedNames[0] : p))
  }, [hasNames, claimed, ownedNames])
  // Only the part before the '#': the suffix is the protocol's, not something you type.
  const [typed, setTyped] = useState(base)

  const wasSaving = useRef(false)
  useEffect(() => {
    if (accountChanged || (wasSaving.current && !saving && saveError == null)) onClose()
    wasSaving.current = saving
  }, [accountChanged, saving, saveError, onClose])

  const chosen = tab === 'unique' ? picked : typed.trim()
  const valid = tab === 'unique' ? chosen !== '' : isValidName(chosen)
  const unchanged = chosen === (tab === 'unique' ? currentName : base)
  const canSave = valid && !unchanged && !saving
  if (accountChanged) return null
  if (profile == null) return saveError == null ? null : (
    <ModalShell title="Edit Username" onClose={onClose} width={520} bodyClassName={styles.body}>
      <p role="alert">{saveError}</p>
    </ModalShell>
  )

  return (
    <ModalShell
      title="Edit Username"
      onClose={onClose}
      width={520}
      bodyClassName={styles.body}
    >
      {hasNames && (
        <Tabs
          variant="underline"
          items={NAME_TABS}
          value={tab}
          onChange={(id) => {
            dismissSaveError()
            setTab(id)
          }}
          aria-label="Name type"
        />
      )}

      {tab === 'unique' ? (
        <Select
          aria-label="Claimed name"
          variant="light"
          value={picked}
          options={ownedNames.map((n) => ({ value: n, label: n }))}
          onChange={setPicked}
        />
      ) : (
        <>
          <div className={styles.field}>
            <TextInput
              aria-label="Username"
              variant="light"
              value={typed}
              maxLength={NAME_MAX}
              invalid={typed.trim() !== '' && !isValidName(typed.trim())}
              onChange={(v) => {
                dismissSaveError()
                setTyped(v)
              }}
            />
            {
}
            <span className={styles.suffix}>{suffix}</span>
          </div>
          <div className={styles.count}>
            {typed.trim().length}/{NAME_MAX}
          </div>
          {typed.trim() !== '' && !isValidName(typed.trim()) && (
            <div className={styles.hint}>Letters and numbers only, up to {NAME_MAX} characters.</div>
          )}
        </>
      )}

      {saveError != null && <div className={styles.error}>{saveError}</div>}

      {/* Actions sit in the body: the claim panel fills the
          bottom under them, so a footer would land under it. */}
      <div className={styles.actions}>
        <Button appearance="hud" variant="secondary" onClick={onClose} disabled={saving}>
          CANCEL
        </Button>
        <Button appearance="hud" variant="primary" onClick={() => save({ name: chosen })} disabled={!canSave}>
          {saving ? 'SAVING…' : 'SAVE'}
        </Button>
      </div>

      <div className={styles.promo}>
        <h3 className={styles.promoTitle}>
          {hasNames ? 'Unlock more possibilities with multiple NAMEs!' : 'Claim a unique NAME for the full Decentraland experience!'}
        </h3>
        <p className={styles.promoBody}>
          {hasNames
            ? 'Each NAME adds a World to your collection and increases your overall World size limits. Plus, NAMEs are each worth 100 Voting Power!'
            : 'A NAME comes with a World you can build and host events in, and grants DAO Voting Power too!'}
        </p>
        <Button appearance="hud" variant="primary" onClick={() => {
          track('name_claim_requested')
          window.open(NAMES_URL, '_blank', 'noopener')
        }}>
          CLAIM NAME
        </Button>
      </div>
    </ModalShell>
  )
}

export function openNameEdit(): () => void {
  return openPopup((close) => <NameEditModal onClose={close} />)
}
