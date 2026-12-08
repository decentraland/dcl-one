
import { useState } from 'react'
import { openPopup } from '../../design'
import type { PermissionLevelChoice, PermissionRequestMessage, PermissionRuleLevel } from '@explorer-core/engine/protocol'
import type { PermissionSubject } from '../session/useEngineSession'
import styles from './PermissionDialog.module.css'
import { Button } from '@dcl/one-ui'

// PermissionType (serde enum name) → the "wants permission to {…}" clause. Mirrors the engine's
// PermissionStrings::passive in crates/common/src/structs.rs. Unknown types get a generic fallback.
const PASSIVE: Record<string, string> = {
  MovePlayer: 'move your avatar within the scene bounds',
  ForceCamera: 'temporarily change the camera view',
  PlayEmote: 'make your avatar perform an emote',
  SetLocomotion: "temporarily modify your avatar's locomotion settings",
  HideAvatarsNametags: 'temporarily hide player avatars and/or nametags, and/or disables passports',
  DisableVoice: 'temporarily disable voice chat',
  Teleport: 'teleport you to a new location',
  ChangeRealm: 'move you to a new realm',
  SpawnPortable: 'spawn a portable experience',
  KillPortables: 'manage your active portable experiences',
  Web3: 'initiate a web3 transaction with your wallet',
  CopyToClipboard: 'copy text into the clipboard',
  Fetch: 'fetch data from a remote server',
  Websocket: 'open a web socket to communicate with a remote server',
  OpenUrl: 'open a url in your browser',
  OpenExplorerUi: 'open an explorer menu panel (map, backpack, settings, ...) or the purchase confirmation for an item'
}

export function describePermission(ty: string): string {
  return PASSIVE[ty] ?? 'perform a restricted action'
}

const LEVELS: { value: PermissionRuleLevel; label: string }[] = [
  { value: 'visit', label: 'This visit' },
  { value: 'scene', label: 'Always for Scene' },
  { value: 'realm', label: 'Always for Realm' },
  { value: 'global', label: 'Always for Global' }
]

export function LockIcon(): React.JSX.Element {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <rect x="4" y="10" width="16" height="11" rx="2" fill="currentColor" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

type Mode =
  | { kind: 'request'; request: PermissionRequestMessage; onResolve: (allow: boolean, level: PermissionLevelChoice) => void }
  | { kind: 'review'; subject: PermissionSubject; initial: PermissionRuleLevel; storedOnly?: boolean; onRule: (allow: boolean, level: PermissionRuleLevel) => void }

function Card({
  label,
  prompt,
  additional,
  initial,
  storedOnly = false,
  onChoose
}: {
  label: string
  prompt: React.ReactNode
  additional?: string
  storedOnly?: boolean
  initial: PermissionRuleLevel
  onChoose: (allow: boolean, level: PermissionRuleLevel) => void
}): React.JSX.Element {
  const [level, setLevel] = useState<PermissionRuleLevel>(initial)

  // Just the card: the popup layer draws the scrim. A click here must not dismiss it.
  return (
    <div className={styles.modal} role="alertdialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()}>
      <span className={styles.icon}>
        <LockIcon />
      </span>
      <div className={styles.prompt}>{prompt}</div>
      {additional ? <div className={styles.additional}>{additional}</div> : null}

      <div className={styles.options} role="radiogroup" aria-label="Apply this decision">
        {LEVELS.filter((opt) => !storedOnly || opt.value !== 'visit').map((opt) => (
          <label key={opt.value} className={styles.option}>
            <input
              className={styles.input}
              type="radio"
              name="permission-level"
              checked={level === opt.value}
              onChange={() => setLevel(opt.value)}
            />
            <span className={`${styles.radio} ${level === opt.value ? styles.radioOn : ''}`.trim()}>
              {level === opt.value ? <span className={styles.radioDot} /> : null}
            </span>
            {opt.label}
          </label>
        ))}
      </div>

      <div className={styles.actions}>
        <Button appearance="hud" variant="ghost" className={styles.deny} onClick={() => onChoose(false, level)}>
          Deny
        </Button>
        <Button appearance="hud" variant="primary" onClick={() => onChoose(true, level)}>
          Allow
        </Button>
      </div>
    </div>
  )
}

export function PermissionDialog(mode: Mode): React.JSX.Element {
  if (mode.kind === 'request') {
    const { request, onResolve } = mode
    return (
      <Card
        label="Scene permission request"
        prompt={
          <>
            The scene <span className={styles.scene}>{request.sceneName || 'A scene'}</span> wants permission to {describePermission(request.ty)}
          </>
        }
        additional={request.additional}
        initial="visit"
        onChoose={onResolve}
      />
    )
  }
  const { subject, initial, storedOnly, onRule } = mode
  return <Card label="Scene permission review" prompt={describeSubject(subject)} initial={initial} storedOnly={storedOnly} onChoose={onRule} />
}

function describeSubject(subject: PermissionSubject): React.ReactNode {
  const passive = describePermission(subject.ty)
  if (subject.scope === 'visit' || subject.scope === 'scene') {
    const verb = subject.value === 'Allow' ? 'may' : subject.value === 'Deny' ? 'may not' : 'asks before it can'
    return (
      <>
        The scene <span className={styles.scene}>{subject.sceneName || 'A scene'}</span> {verb} {passive}
        {subject.scope === 'visit' ? ' this visit' : ''}
      </>
    )
  }
  const verb = subject.value === 'Allow' ? 'may' : subject.value === 'Deny' ? 'may not' : 'ask before they'
  return (
    <>
      Scenes{subject.scope === 'realm' ? ' in this realm' : ''} {verb} {passive}
    </>
  )
}

/** Opens a scene-permission prompt as a popup. Escape or scrim-click denies once. Resolves exactly once. */
export function openPermissionDialog(
  request: PermissionRequestMessage,
  resolve: (id: number, allow: boolean, level: PermissionLevelChoice) => void
): () => void {
  let settled = false
  const done = (allow: boolean, level: PermissionLevelChoice): void => {
    if (settled) return
    settled = true
    resolve(request.id, allow, level)
  }
  return openPopup(
    (close) => (
      <PermissionDialog
        kind="request"
        request={request}
        onResolve={(allow, level) => {
          done(allow, level)
          close()
        }}
      />
    ),
    { onClose: () => done(false, 'once') }
  )
}

export function openPermissionReview(
  subject: PermissionSubject,
  setRule: (subject: PermissionSubject, allow: boolean, level: PermissionRuleLevel) => void,
  initial: PermissionRuleLevel = 'visit',
  storedOnly = false
): () => void {
  return openPopup((close) => (
    <PermissionDialog
      kind="review"
      subject={subject}
      initial={initial}
      storedOnly={storedOnly}
      onRule={(allow, level) => {
        setRule(subject, allow, level)
        close()
      }}
    />
  ))
}
