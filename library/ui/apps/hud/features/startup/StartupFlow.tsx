import { useCallback, useEffect, useRef, useState } from 'react'
import { LogoPattern } from '../../design'
import { EngineViewport } from '../engine/EngineViewport'
import { useSession } from '../session/SessionContext'
import { NewAccountLook, type LookChoice } from './NewAccountLook'
import { NewAccountName } from './NewAccountName'
import { PRESETS } from './presets'
import { Verifying } from './Verifying'
import type { LoginMethod } from '@explorer-core/features/auth/sso'
import { track } from '@explorer-core/lib/analytics'
import { VERIFY_TIMED_OUT, type LoginFlow } from '../session/useEngineSession'
import { GuestOrSignUp } from './GuestOrSignUp'
import { LoginSelection } from './LoginSelection'
import { StartupFooter } from './StartupFooter'
import { StartupSplash } from './StartupSplash'
import { VerificationOtp } from './VerificationOtp'
import { showConnectionError } from './connectionError'
import { startupScreen } from './startupScreen'
import type { LoginMusic } from './useLoginMusic'
import styles from './StartupFlow.module.css'

type View =
  | { screen: 'guestOrSignUp' }
  | { screen: 'loginSelection'; email: string; emailError: boolean }
  | { screen: 'verificationOtp'; email: string }

export function StartupFlow({
  flow,
  music
}: {
  flow: LoginFlow
  music: LoginMusic
}): React.JSX.Element {
  const session = useSession()
  const [view, setView] = useState<View>({ screen: 'guestOrSignUp' })
  const [step, setStep] = useState<'look' | 'name'>('look')
  const [look, setLook] = useState<LookChoice>({ body: 'a', slot: 0 })
  const { showLook } = session.welcome
  const inWelcome = session.phase === 'welcome'
  useEffect(() => {
    if (inWelcome) return
    setStep('look')
    setLook({ body: 'a', slot: 0 })
  }, [inWelcome])
  const wear = useCallback(
    (choice: LookChoice) => {
      setLook(choice)
      showLook(
        (choice.body === 'a' ? 0 : 4) + choice.slot + 1,
        PRESETS[choice.body][choice.slot].look
      )
    },
    [showLook]
  )
  const attempt = useRef<'guest' | 'account' | null>(null)
  const { error } = flow
  useEffect(() => {
    if (error == null) return
    const abort = new AbortController()
    showConnectionError(attempt.current === 'account' && error !== VERIFY_TIMED_OUT ? error : undefined, abort.signal)
    return () => abort.abort()
  }, [error])

  useEffect(() => {
    if (error != null) setView({ screen: 'guestOrSignUp' })
  }, [error])
  const welcomeError = session.welcome.error
  useEffect(() => {
    if (welcomeError != null) showConnectionError()
  }, [welcomeError])

  // Signed in: Verifying while the account loads (and an existing account's terms are answered for
  // it), then a new account's look and name; anyone else goes on to the lobby.
  if (session.phase === 'welcome') {
    const welcome = session.welcome
    if (welcome.pending || !welcome.newProfile)
      return (
        <StartupFrame music={music}>
          <Verifying onCancel={flow.cancelSignIn} />
        </StartupFrame>
      )
    return (
      <StartupFrame
        music={music}
        stage={<EngineViewport region="signin" report={session.setEngineViewport} />}
        stageReady={session.signinStageReady}
      >
        {step === 'look' ? (
          <NewAccountLook
            initial={look}
            onShow={wear}
            onContinue={() => {
              track('avatar_complete', { body_type: look.body === 'a' ? 'male' : 'female', preset_slot: look.slot })
              setStep('name')
            }}
            onBack={session.logout}
          />
        ) : (
          <NewAccountName
            email={welcome.email}
            saving={welcome.saving}
            onJumpIn={(name, newsletter) => welcome.accept(name, newsletter)}
            onBack={session.logout}
            onLegal={welcome.openLegal}
          />
        )}
      </StartupFrame>
    )
  }

  const screen = startupScreen(flow)
  if (screen === 'splash') return <StartupSplash />
  if (flow.emailQueued && !flow.engineReady)
    return (
      <StartupFrame music={music}>
        <Verifying />
      </StartupFrame>
    )
  const toMethods = (email = '', emailError = false): void =>
    setView({ screen: 'loginSelection', email, emailError })
  const signInWith = (method: LoginMethod): void => {
    attempt.current = 'account'
    flow.startWithAccount(method)
  }

  const current: View =
    screen === 'browserSignIn' && view.screen !== 'loginSelection'
      ? { screen: 'loginSelection', email: '', emailError: false }
      : view
  return (
    <StartupFrame music={music}>
      {current.screen === 'guestOrSignUp' && (
        <GuestOrSignUp
          flow={flow}
          onGuest={() => {
            attempt.current = 'guest'
            flow.exploreAsGuest()
          }}
          onLogInOrSignUp={() => toMethods()}
        />
      )}
      {current.screen === 'loginSelection' && (
        <LoginSelection
          flow={flow}
          initialEmail={current.email}
          initialEmailError={current.emailError}
          inProgress={screen === 'browserSignIn'}
          onBack={() => setView({ screen: 'guestOrSignUp' })}
          onEmailSent={(email) => setView({ screen: 'verificationOtp', email })}
          onMethod={signInWith}
          onCancel={flow.cancelLogin}
        />
      )}
      {current.screen === 'verificationOtp' && (
        <VerificationOtp
          flow={flow}
          email={current.email}
          onBack={() => toMethods(current.email)}
          onInvalidEmail={() => toMethods(current.email, true)}
        />
      )}
    </StartupFrame>
  )
}

function StartupFrame({
  music,
  stage,
  stageReady = false,
  children
}: {
  music: LoginMusic
  stage?: React.ReactNode
  stageReady?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div className={styles.root}>
      <div className={`${styles.backdrop} ${stage != null && stageReady ? styles.backdropAway : ''}`.trim()}>
        <LogoPattern />
      </div>
      <div className={styles.canvas}>
        {stage != null && <div className={styles.stage}>{stage}</div>}
        {children}
        <StartupFooter music={music} />
      </div>
    </div>
  )
}
