// The dialog that adds one link to the passport's links: a title and an address. It only hands the
// link back; the Links section saves it with the rest of its changes.

import { Button, InputExplorerNames } from '@dcl/one-ui'
import { useState } from 'react'
import { Modal, ModalActions, ModalTitle, openPopup } from '../../design'
import { LINK_TITLE_MAX, LINK_URL_MAX, linkUrlToStore } from '@explorer-core/features/profile/profileFields'
import dialog from '../../design/ExplorerDialog.module.css'
import styles from './AddLinkModal.module.css'

export interface ProfileLink {
  title: string
  url: string
}

function AddLinkModal({ onAdd, onClose }: { onAdd: (link: ProfileLink) => void; onClose: () => void }): React.JSX.Element {
  const [title, setTitle] = useState('')
  const [url, setUrl] = useState('')
  // The passport draws a link as a real anchor and the content service checks its form, so only an
  // address that opens and can be stored is added.
  const address = linkUrlToStore(url)
  const refusal =
    address == null ? 'Enter a full address that starts with http:// or https://'
    : address.length > LINK_URL_MAX ? `This address is too long: the limit is ${LINK_URL_MAX.toLocaleString('en-US')} characters`
    : null
  const link = { title: title.trim(), url: address ?? '' }
  const canAdd = link.title !== '' && refusal == null
  // Half an address is not wrong yet: the mark and its reason wait until the field is left, or Enter
  // asks for a link that cannot be added, and then stay until the address is one.
  const [urlLeft, setUrlLeft] = useState(false)
  const urlRefused = urlLeft && url.trim() !== '' && refusal != null
  // Enter in a field is this dialog's key, taken whether or not the link can be added yet, so nothing
  // behind the dialog acts on the same press.
  const addOnEnter = (e: React.KeyboardEvent): void => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    e.stopPropagation()
    if (canAdd) onAdd(link)
    else setUrlLeft(true)
  }

  // The design system's Explorer modal: no close button, CANCEL and Escape dismiss it.
  return (
    <Modal look="explorer" className={dialog.card} ariaLabel="Add link">
      <ModalTitle title={<span className={dialog.headingStart}>Add link</span>} />
      <div className={styles.fields}>
        <InputExplorerNames
          label="Link title"
          labelHidden
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={addOnEnter}
          maxLength={LINK_TITLE_MAX}
          counter={`${title.length}/${LINK_TITLE_MAX}`}
          placeholder="Link title (e.g. Instagram)"
        />
        {/* Why SAVE is held back, under the address and said as it happens: leaving the field is what shows it, so
            the field's own description would go unread. */}
        <div aria-live="polite">
          <InputExplorerNames
            label="Link URL"
            labelHidden
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={addOnEnter}
            onBlur={() => setUrlLeft(true)}
            error={urlRefused ? refusal : undefined}
            placeholder="Enter URL"
          />
        </div>
      </div>
      <ModalActions equal className={dialog.actions}>
        <Button variant="secondaryDark" size="lg" onClick={onClose}>
          CANCEL
        </Button>
        <Button variant="primary" size="lg" disabled={!canAdd} onClick={() => onAdd(link)}>
          SAVE
        </Button>
      </ModalActions>
    </Modal>
  )
}

/** Ask for a link to add: resolves it, or null when the dialog is dismissed. */
export function askForLink(): Promise<ProfileLink | null> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (link: ProfileLink | null): void => {
      if (settled) return
      settled = true
      resolve(link)
    }
    openPopup(
      (close) => (
        <AddLinkModal
          onClose={close}
          onAdd={(link) => {
            settle(link)
            close()
          }}
        />
      ),
      { onClose: () => settle(null) }
    )
  })
}
