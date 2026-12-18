// The offer to report a freeze or a sustained low frame rate the engine detected
// (src/perf/performance_issue.rs). A toast, not a popup: it takes no focus and never stands
// between the player and the world. The engine sends one issue per episode; while the offer is up,
// later ones are dropped, and a popup opening takes it down. Once the player answers it (Report or
// Dismiss), no offer is shown for OFFER_COOLDOWN_MS, so an issue that keeps coming back does not
// keep asking. "Don't show this again" is stored as it is ticked, so every way the toast goes away
// keeps the choice.

import type { PerformanceIssue } from '@explorer-core/engine/generated'
import { getPref, PREF, setPref } from '@explorer-core/lib/prefs'
import { CheckboxLabel } from '@dcl/one-ui'
import { dismissToast, hasOpenPopup, isToastShown, showToast, subscribePopups } from '../../design'
import styles from './performanceIssueToast.module.css'

export const PERFORMANCE_ISSUE_TOAST_KEY = 'performance-issue'

/** How long no offer is shown after the player answered one. */
export const OFFER_COOLDOWN_MS = 10 * 60 * 1000

/** `Date.now()` before which no offer is shown; 0 until the player answers one. */
let offersHeldUntilMs = 0

/** Clears the cooldown; for tests. */
export function resetPerformanceIssueOfferCooldown(): void {
  offersHeldUntilMs = 0
}

function holdOffers(): void {
  offersHeldUntilMs = Date.now() + OFFER_COOLDOWN_MS
}

let stopWatchingPopups: (() => void) | null = null

/** Takes the offer down when a popup opens: the popup is what the player is asked about now. */
function watchPopups(): void {
  stopWatchingPopups?.()
  const stop = subscribePopups(() => {
    if (isToastShown(PERFORMANCE_ISSUE_TOAST_KEY) && !hasOpenPopup()) return
    dismissToast(PERFORMANCE_ISSUE_TOAST_KEY)
    stop()
    if (stopWatchingPopups === stop) stopWatchingPopups = null
  })
  stopWatchingPopups = stop
}

/** What the engine measured, in the player's words. */
export function describePerformanceIssue(issue: PerformanceIssue): string {
  return issue.type === 'freeze'
    ? `The client froze for ${issue.seconds.toFixed(1)} seconds.`
    : `The frame rate averaged ${issue.fps.toFixed(0)} FPS.`
}

/** Offers the report unless the player opted out or answered one within the cooldown, a popup
 *  holds the screen or the offer is up. */
export function offerPerformanceIssueReport(issue: PerformanceIssue, options: { popupOpen: boolean; report: () => void }): void {
  if (options.popupOpen || isToastShown(PERFORMANCE_ISSUE_TOAST_KEY)) return
  if (Date.now() < offersHeldUntilMs) return
  if (getPref(PREF.performanceIssuePromptDismissed) === '1') return
  showToast(
    <div className={styles.content}>
      <strong>Performance issue detected</strong>
      <span>We noticed a drop in performance while you were exploring. Would you like to send us a report to help improve the experience?</span>
      <span className={styles.detail}>{describePerformanceIssue(issue)}</span>
      <CheckboxLabel
        appearance="hud"
        label="Don't show this again"
        onCheckedChange={(checked) => setPref(PREF.performanceIssuePromptDismissed, checked ? '1' : '0')}
      />
    </div>,
    {
      key: PERFORMANCE_ISSUE_TOAST_KEY,
      duration: null,
      dismissible: true,
      dismissLabel: 'Dismiss the performance issue offer',
      onDismiss: holdOffers,
      action: {
        label: 'Report',
        ariaLabel: 'Report the performance issue',
        onClick: () => {
          holdOffers()
          options.report()
        }
      }
    }
  )
  watchPopups()
}
