// from: auth@e081cc6:src/components/Pages/QuickSetupPage/QuickSetupPage.tsx. decentraland/auth is Apache-2.0.
// Left out on purpose: the upstream animated background and its shadow, the celebration animation
// of the ready screen, and the arrow, body-type and randomize icons on the buttons.
import { useEffect, useRef, type ReactNode } from 'react'
import {
  Button,
  CheckboxLabel,
  DclLogo,
  FieldError,
  InputWebCreatorTools,
  Spinner,
  WebSelect
} from '../../../index'
import { quickSetupCopy as copy } from './quick-setup-copy'
import styles from './QuickSetup.module.css'

export type QuickSetupBodyType = 'A' | 'B'

export type QuickSetupProps = {
  /** `checking` while the account is looked at, `form` to set it up, `ready` once its profile is saved. */
  phase: 'checking' | 'form' | 'ready'
  name: string
  onNameChange: (name: string) => void
  maxNameLength: number
  /** Whether the name breaks the rule `copy.usernameRule` states. */
  nameInvalid: boolean
  /** The email the account signed in with: the form offers the newsletter for it instead of asking for one. */
  inheritedEmail: string | null
  email: string
  /** Whether the typed email fails the host's check: the field states `copy.emailInvalid`. */
  emailInvalid?: boolean
  onEmailChange: (email: string) => void
  subscribe: boolean
  onSubscribeChange: (subscribe: boolean) => void
  agree: boolean
  onAgreeChange: (agree: boolean) => void
  bodyType: QuickSetupBodyType
  onBodyTypeChange: (bodyType: QuickSetupBodyType) => void
  onRandomize: () => void
  canSubmit: boolean
  /** While the profile is being saved: every control is disabled. */
  deploying: boolean
  /** A save's error; when a save ends with one, the focus moves to it. */
  deployError: string | null
  onSubmit: () => void
  onStartExploring: () => void
  /**
   * The chosen look, drawn by the host. The side that holds it shows on wide screens only:
   * on narrow ones the host passes none, so the hidden side loads nothing.
   */
  avatar?: ReactNode
}

const required = <span aria-hidden="true">*</span>

/** The profile setup a new account goes through: a name, the newsletter, the terms and a default look. */
export function QuickSetup({
  phase,
  name,
  onNameChange,
  maxNameLength,
  nameInvalid,
  inheritedEmail,
  email,
  emailInvalid = false,
  onEmailChange,
  subscribe,
  onSubscribeChange,
  agree,
  onAgreeChange,
  bodyType,
  onBodyTypeChange,
  onRandomize,
  canSubmit,
  deploying,
  deployError,
  onSubmit,
  onStartExploring,
  avatar = null
}: QuickSetupProps) {
  const errorAlert = useRef<HTMLDivElement>(null)
  const wasDeploying = useRef(deploying)
  useEffect(() => {
    if (wasDeploying.current && !deploying && deployError) errorAlert.current?.focus()
    wasDeploying.current = deploying
  }, [deploying, deployError])

  if (phase === 'checking') {
    return (
      <main className={styles.page}>
        <div className={styles.centered}>
          <Spinner variant="light" size={40} label={copy.loading} />
        </div>
      </main>
    )
  }

  if (phase === 'ready') {
    return <Ready onStartExploring={onStartExploring} />
  }

  return (
    <main className={styles.page}>
      <div className={styles.content}>
        <section className={styles.formSide}>
          <DclLogo size={64} />
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault()
              onSubmit()
            }}
            noValidate
          >
            <h1 className={styles.title}>
              {copy.welcome} <span className={styles.brand}>{copy.decentraland}</span>
            </h1>
            <InputWebCreatorTools
              label={
                <>
                  {copy.usernameLabel}
                  {required}
                </>
              }
              placeholder={copy.usernamePlaceholder}
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
              maxLength={maxNameLength}
              counter={`${name.length}/${maxNameLength}`}
              error={
                nameInvalid ? copy.usernameRule.replace('{max}', String(maxNameLength)) : undefined
              }
              autoComplete="nickname"
              required
              disabled={deploying}
            />
            {inheritedEmail ? (
              <CheckboxLabel
                label={copy.newsletterSubscribe}
                checked={subscribe}
                onChange={(event) => onSubscribeChange(event.target.checked)}
                disabled={deploying}
              />
            ) : (
              <InputWebCreatorTools
                label={copy.emailLabel}
                placeholder={copy.emailPlaceholder}
                type="email"
                value={email}
                onChange={(event) => onEmailChange(event.target.value)}
                description={copy.emailHelper}
                error={emailInvalid ? copy.emailInvalid : undefined}
                autoComplete="email"
                disabled={deploying}
              />
            )}
            <CheckboxLabel
              checked={agree}
              onChange={(event) => onAgreeChange(event.target.checked)}
              required
              disabled={deploying}
              label={
                <span>
                  {copy.agreePrefix}{' '}
                  <a href="/terms" target="_blank" rel="noreferrer" className={styles.link}>
                    {copy.termsOfUse}
                  </a>{' '}
                  {copy.agreeConnector}{' '}
                  <a href="/privacy" target="_blank" rel="noreferrer" className={styles.link}>
                    {copy.privacyPolicy}
                  </a>
                  .{required}
                </span>
              }
            />
            {deployError ? (
              <div ref={errorAlert} role="alert" tabIndex={-1}>
                <FieldError>{deployError}</FieldError>
              </div>
            ) : null}
            <Button type="submit" size="md" disabled={!canSubmit || deploying}>
              {deploying ? copy.entering : copy.letsGo}
            </Button>
          </form>
        </section>
        <section className={styles.avatarSide}>
          <div className={styles.preview}>{avatar}</div>
          <div className={styles.controls}>
            <WebSelect
              label={copy.bodyType}
              labelHidden
              value={bodyType}
              disabled={deploying}
              onChange={(event) => onBodyTypeChange(event.target.value === 'B' ? 'B' : 'A')}
            >
              <option value="A">{copy.bodyTypeA}</option>
              <option value="B">{copy.bodyTypeB}</option>
            </WebSelect>
            <Button variant="outline" size="md" onClick={onRandomize} disabled={deploying}>
              {copy.randomize}
            </Button>
          </div>
          <p className={styles.note}>{copy.customizeLater}</p>
        </section>
      </div>
    </main>
  )
}

/** The saved profile's screen; its heading takes the focus, so the change is announced. */
function Ready({ onStartExploring }: { onStartExploring: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [])
  return (
    <main className={styles.page}>
      <div className={styles.centered}>
        <h1 ref={heading} tabIndex={-1} className={styles.celebration}>
          {copy.accountReady}
        </h1>
        <Button size="md" onClick={onStartExploring}>
          {copy.startExploring}
        </Button>
      </div>
    </main>
  )
}
