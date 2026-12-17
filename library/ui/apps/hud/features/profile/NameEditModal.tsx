// Editing your NAME, in its own popup — reached by the pencil beside the name on your passport.
//
// It is separate from the rest of profile editing because the choice is structural rather than a
// field: a wallet holding claimed NAMEs picks one from a list, and anyone can instead set a
// free-text name, which the protocol makes unique by appending four hex digits of the address.
// The card is the design system's Explorer modal with no close button: CANCEL and Escape dismiss it.

import { useEffect, useRef, useState } from 'react'
import { GetNameButton, Modal, ModalActions, ModalTitle, Tabs, openPopup, type TabItem } from '../../design'
import { useSession } from '../session/SessionContext'
import { splitName } from '@explorer-core/lib/identity'
import { track } from '@explorer-core/lib/analytics'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { NAME_MAX, isValidName } from '@explorer-core/features/profile/profileFields'
import { addressSuffix } from '@explorer-core/engine/profileEdit'
import dialog from '../../design/ExplorerDialog.module.css'
import styles from './NameEditModal.module.css'
import nameArt from '../../assets/backpack/outfits-name-banner.webp'
import { useShopLinks } from '../shop/whereShopOpens'
import { Button, Dropdown, InputExplorerNames } from '@dcl/one-ui'

type Tab = 'unique' | 'custom'
const NAME_TABS: TabItem<Tab>[] = [
  { id: 'unique', label: 'UNIQUE NAME' },
  { id: 'custom', label: 'NON-UNIQUE NAME' }
]

export function NameEditModal({ onClose }: { onClose: () => void }): React.JSX.Element | null {
  const session = useSession()
  // GET A NAME: the in-world Shop's Names where this HUD runs it; otherwise the claim page on the web, as the
  // communities modal's GET A NAME.
  const shop = useShopLinks()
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
  // The passport asks for the list when it opens, but that is a catalyst round trip and this popup
  // can open first. When the list lands, a claimed NAME's owner belongs on the picker — once; a
  // tab they chose themselves afterwards is theirs to keep.
  const hadNames = useRef(hasNames)
  useEffect(() => {
    if (hadNames.current || !hasNames) return
    hadNames.current = true
    if (claimed) setTab('unique')
    setPicked((p) => (p === '' ? ownedNames[0] : p))
  }, [hasNames, claimed, ownedNames])
  // Only the part before the '#': the suffix is the protocol's, not something you type.
  const [typed, setTyped] = useState(base)

  // The save state is the session's, shared with the passport's editors behind this dialog, so the
  // dialog tracks its own save: it closes once that one has landed, and shows only that one's refusal.
  const mine = useRef(false)
  const [failed, setFailed] = useState(false)
  const wasSaving = useRef(false)
  useEffect(() => {
    const ended = wasSaving.current && !saving
    wasSaving.current = saving
    if (accountChanged) return onClose()
    if (!ended || !mine.current) return
    mine.current = false
    if (saveError == null) onClose()
    else setFailed(true)
  }, [accountChanged, saving, saveError, onClose])
  const ownError = failed ? saveError : null
  // Only its own message is this dialog's to take down: an editor's stays with its unsaved edits.
  const dismissOwnError = (): void => {
    if (!failed) return
    dismissSaveError()
    setFailed(false)
  }
  const saveName = (name: string): void => {
    mine.current = true
    setFailed(false)
    save({ name })
  }

  // A claimed NAME can only be picked once the list has arrived; a typed one must be deployable.
  // The typed field holds only the part before the '#', so it is compared against that part of the
  // current name — comparing it against the whole thing would make an untouched name look edited.
  const chosen = tab === 'unique' ? picked : typed.trim()
  const valid = tab === 'unique' ? chosen !== '' : isValidName(chosen)
  const unchanged = chosen === (tab === 'unique' ? currentName : base)
  const canSave = valid && !unchanged && !saving
  if (accountChanged) return null
  const title = <ModalTitle title={<span className={dialog.headingStart}>Edit username</span>} />
  if (profile == null) return saveError == null ? null : (
    <Modal look="explorer" className={dialog.card} ariaLabel="Edit username">
      {title}
      <p role="alert">{saveError}</p>
      <ModalActions className={dialog.actions}>
        <Button variant="secondaryDark" size="lg" onClick={onClose}>
          CANCEL
        </Button>
      </ModalActions>
    </Modal>
  )
  const typedRefused = typed.trim() !== '' && !isValidName(typed.trim())

  return (
    <Modal look="explorer" className={`${dialog.card} ${styles.card}`} ariaLabel="Edit username">
      <div className={styles.head}>
        {title}
        {hasNames && (
          <Tabs
            variant="underline"
            items={NAME_TABS}
            value={tab}
            onChange={(id) => {
              dismissOwnError()
              setTab(id)
            }}
            aria-label="Name type"
          />
        )}
      </div>

      <div className={styles.fields}>
        {tab === 'unique' ? (
          <Dropdown
            variant="white"
            label="Claimed name"
            labelHidden
            value={picked}
            options={ownedNames.map((n) => ({ value: n, label: n }))}
            onChange={setPicked}
            whileOpen={registerCancelLayer}
          />
        ) : (
          // The protocol appends the suffix to any non-claimed name: it stands inside the field, after the name.
          <InputExplorerNames
            label="Username"
            labelHidden
            value={typed}
            maxLength={NAME_MAX}
            suffix={suffix}
            counter={`${typed.trim().length}/${NAME_MAX}`}
            error={typedRefused ? `Letters and numbers only, up to ${NAME_MAX} characters.` : undefined}
            onChange={(e) => {
              dismissOwnError()
              setTyped(e.target.value)
            }}
          />
        )}
        {ownError != null && <div className={styles.error}>{ownError}</div>}
      </div>

      <ModalActions equal className={dialog.actions}>
        <Button variant="secondaryDark" size="lg" onClick={onClose} disabled={saving}>
          CANCEL
        </Button>
        <Button variant="primary" size="lg" onClick={() => saveName(chosen)} disabled={!canSave}>
          {saving ? 'SAVING…' : 'SAVE'}
        </Button>
      </ModalActions>

      {/* The banner fills the card's bottom, under the buttons: the pitch differs with what the wallet holds, the
          destination doesn't. */}
      <div className={styles.promo}>
        <div className={styles.promoText}>
          <h3 className={styles.promoTitle}>{hasNames ? 'Do more with multiple NAMEs' : 'Claim a unique NAME for the full Decentraland experience!'}</h3>
          <p className={styles.promoBody}>
            {hasNames
              ? 'Each NAME adds a World to your collection and raises your total World size limit. Every NAME also gives you 100 Voting Power.'
              : 'A NAME comes with a World you can build and host events in, and grants DAO Voting Power too!'}
          </p>
          <GetNameButton
            size="lg"
            onClick={() => {
              track('name_claim_requested')
              shop.names()
            }}
          />
        </div>
        <img className={styles.promoArt} src={nameArt} alt="" />
      </div>
    </Modal>
  )
}

/** Open the name editor over the passport. */
export function openNameEdit(): () => void {
  return openPopup((close) => <NameEditModal onClose={close} />)
}
