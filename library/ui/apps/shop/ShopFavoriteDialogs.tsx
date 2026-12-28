// from: marketplace@f3956826:webapp/src/components/Modals/SaveToListModal (save an item into the account's lists),
//       webapp/src/components/Modals/CreateOrEditListModal (a list's name, description and privacy) and
//       webapp/src/components/Modals/ConfirmDeleteListModal (deleting a list asks first)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { useId, type ReactNode, type RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CheckboxLabel } from '../../components/CheckboxLabel/CheckboxLabel'
import { WebTextarea } from '../../components/InputField/InputFieldWebControls'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { Modal } from '../../components/Modal/Modal'
import { RadioLabel } from '../../components/RadioLabel/RadioLabel'
import { Spinner } from '../../components/Spinner/Spinner'
import { Tag } from '../../components/Tag/Tag'
import { GeneralAdd } from '../../foundations/icons/general'
import styles from './ShopFavoriteDialogs.module.css'

export type ShopListDraft = { name: string; description: string; isPrivate: boolean }

export type ShopListFieldsProps = {
  draft: ShopListDraft
  onChange: (draft: ShopListDraft) => void
  nameMax: number
  descriptionMax: number
  nameError?: string
  descriptionError?: string
  disabled?: boolean
}

/** A list's name, description and who can see it. */
export function ShopListFields({ draft, onChange, nameMax, descriptionMax, nameError, descriptionError, disabled }: ShopListFieldsProps) {
  const id = useId()
  return (
    <div className={styles.fields}>
      <InputWebCreatorTools
        label="Name"
        value={draft.name}
        maxLength={nameMax + 8}
        hint={`${draft.name.length}/${nameMax}`}
        error={nameError}
        disabled={disabled}
        onChange={(event) => onChange({ ...draft, name: event.target.value })}
      />
      <WebTextarea
        label="Description (optional)"
        rows={3}
        value={draft.description}
        hint={`${draft.description.length}/${descriptionMax}`}
        error={descriptionError}
        disabled={disabled}
        onChange={(event) => onChange({ ...draft, description: event.target.value })}
      />
      <fieldset className={styles.privacy} disabled={disabled}>
        <legend className={styles.legend}>Who can see it</legend>
        <RadioLabel
          name={`${id}-privacy`}
          checked={draft.isPrivate}
          onChange={() => onChange({ ...draft, isPrivate: true })}
          label={
            <span className={styles.choice}>
              <span className={styles.choiceName}>Private</span>
              <span className={styles.choiceHint}>Only you</span>
            </span>
          }
        />
        <RadioLabel
          name={`${id}-privacy`}
          checked={!draft.isPrivate}
          onChange={() => onChange({ ...draft, isPrivate: false })}
          label={
            <span className={styles.choice}>
              <span className={styles.choiceName}>Shared</span>
              <span className={styles.choiceHint}>Anyone with the link</span>
            </span>
          }
        />
      </fieldset>
    </div>
  )
}

type Common = {
  onClose: () => void
  /** A request is running: nothing can be changed or closed until it ends. */
  busy?: boolean
  /** Why the last request failed, as the reader should read it. */
  error?: string
  returnFocusRef?: RefObject<HTMLElement | null>
}

/** Creates a list, or edits one: its fields, then Cancel and the main action. */
export function ShopListEditorDialog({
  mode,
  fields,
  onSubmit,
  onClose,
  busy,
  error,
  returnFocusRef
}: Common & { mode: 'create' | 'edit'; fields: ShopListFieldsProps; onSubmit: () => void }) {
  const formId = useId()
  return (
    <Modal
      layout="titled"
      title={mode === 'create' ? 'Create a list' : 'Edit list'}
      onClose={onClose}
      dismissible={!busy}
      closeOnBackdrop={false}
      returnFocusRef={returnFocusRef}
      data-testid="shop-list-editor"
      actions={
        <>
          <Button variant="secondary" size="md" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="md" type="submit" form={formId} loading={busy}>
            {mode === 'create' ? 'Create list' : 'Save'}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        aria-label={mode === 'create' ? 'Create a list' : 'Edit list'}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit()
        }}
      >
        <ShopListFields {...fields} disabled={busy} />
        {error && <Alert tone="error">{error}</Alert>}
      </form>
    </Modal>
  )
}

export type ShopSaveToListsRow = { id: string; name: string; isPrivate: boolean; itemsCount: number; checked: boolean }

/**
 * Saves an item into any of the account's lists at once: each list with its box, privacy and count, a way to create
 * one, then Cancel and Save. Creating shows a new list's fields in the same dialog, and Cancel goes back to the lists.
 */
export function ShopSaveToListsDialog({
  itemName,
  rows,
  loading,
  loadError,
  onToggle,
  onCreate,
  onSave,
  saveDisabled,
  onClose,
  busy,
  error,
  create,
  returnFocusRef
}: Common & {
  itemName: string
  rows: readonly ShopSaveToListsRow[]
  loading?: boolean
  /** The lists couldn't be read: shown in place of them, with its own retry. */
  loadError?: ReactNode
  onToggle: (id: string, checked: boolean) => void
  onCreate: () => void
  onSave: () => void
  saveDisabled?: boolean
  /** While a new list is being made: its fields, and what its Create and Cancel do. */
  create?: { fields: ShopListFieldsProps; onSubmit: () => void; onCancel: () => void; busy?: boolean; error?: string }
}) {
  const formId = useId()
  const working = busy || create?.busy
  return (
    <Modal
      layout="titled"
      title={create ? 'Create a list' : 'Save to list'}
      subtitle={create ? undefined : itemName}
      onClose={onClose}
      dismissible={!working}
      closeOnBackdrop={false}
      returnFocusRef={returnFocusRef}
      data-testid="shop-save-to-lists"
      actions={
        create ? (
          <>
            <Button variant="secondary" size="md" onClick={create.onCancel} disabled={create.busy}>
              Cancel
            </Button>
            <Button size="md" type="submit" form={formId} loading={create.busy}>
              Create list
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" size="md" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button size="md" onClick={onSave} disabled={saveDisabled || loading || !!loadError} loading={busy}>
              Save
            </Button>
          </>
        )
      }
    >
      {create ? (
        <form
          id={formId}
          className={styles.form}
          aria-label="Create a list"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            create.onSubmit()
          }}
        >
          <ShopListFields {...create.fields} disabled={create.busy} />
          {create.error && <Alert tone="error">{create.error}</Alert>}
        </form>
      ) : loading ? (
        <div className={styles.loading} role="status">
          <Spinner variant="light" size={24} aria-hidden />
          <span>Loading your lists…</span>
        </div>
      ) : (
        loadError ?? (
          <div className={styles.picks}>
            <ul className={styles.rows} aria-label="Your lists">
              {rows.map((row) => (
                <li key={row.id} className={styles.row}>
                  <CheckboxLabel
                    className={styles.rowCheck}
                    label={row.name}
                    checked={row.checked}
                    disabled={busy}
                    onCheckedChange={(checked) => onToggle(row.id, checked)}
                  />
                  <span className={styles.rowMeta}>
                    <Tag variant={row.isPrivate ? 'private' : 'public'}>{row.isPrivate ? 'Private' : 'Shared'}</Tag>
                    <span className={styles.rowCount}>
                      {row.itemsCount.toLocaleString('en-US')} {row.itemsCount === 1 ? 'item' : 'items'}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <Button variant="text" size="sm" startIcon={<GeneralAdd size={20} />} onClick={onCreate} disabled={busy}>
              Create a list
            </Button>
            {error && <Alert tone="error">{error}</Alert>}
          </div>
        )
      )}
    </Modal>
  )
}

/** Deleting a list asks first: its items stay in the Shop, only the list goes. */
export function ShopDeleteListDialog({ name, onDelete, onClose, busy, error, returnFocusRef }: Common & { name: string; onDelete: () => void }) {
  return (
    <Modal
      layout="titled"
      role="alertdialog"
      title="Delete list"
      onClose={onClose}
      dismissible={!busy}
      returnFocusRef={returnFocusRef}
      data-testid="shop-delete-list"
      actions={
        <>
          <Button variant="secondary" size="md" onClick={onClose} disabled={busy}>
            Keep it
          </Button>
          <Button size="md" tone="danger" onClick={onDelete} loading={busy}>
            Delete
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <p className={styles.body}>
          Delete “{name}”? The items stay in the Shop; only the list goes.
        </p>
        {error && <Alert tone="error">{error}</Alert>}
      </div>
    </Modal>
  )
}
