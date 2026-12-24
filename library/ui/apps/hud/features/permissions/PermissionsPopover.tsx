// Permissions popover beside the sidebar permissions button, for the scene the player stands in:
// what the scene is doing to the player now ("In force now": a held camera, a hidden avatar,
// changed movement), the player's "This visit" answers, then the stored rules for the scene, the
// realm and everywhere. An "In force now" row opens the review on the scene's rule, so what a
// default allowed without asking can be refused from here. Each running portable with something to
// list has the same under its own name, without a realm: no realm rule applies to a portable.
// The rules for everywhere show also where the player stands in no scene: they decide for portables there.
// A row the scene or portable has run into this visit is highlighted — the answer or the rule in
// force for the type — so a silent refusal points at what caused it; a dismissed prompt's refusal
// has no row and shows nothing. Clicking a row clears that answer or rule at once and opens the
// review dialog on its level, so dismissing leaves it cleared. Closes on an outside click or
// Escape, like the nearby-voice popover.

import { Fragment } from 'react'
import { showConfirm } from '../../design'
import { useRailPopover } from '../sidebar/useRailPopover'
import type { PermissionRuleItem, PermissionRuleLevel } from '@explorer-core/engine/protocol'
import type { PermissionRules, PermissionSubject, PortablePermissions, TriggeredPermission, VisitAnswer } from '../session/useEngineSession'
import { KIND_LABEL } from '../portables/PortablesPopover'
import { describePermission, openPermissionReview } from './PermissionDialog'
import styles from './PermissionsPopover.module.css'
import { Button } from '@dcl/one-ui'

const VALUE_LABEL = { Allow: 'always', Deny: 'never', Ask: 'ask' } as const

type Level = 'visit' | 'scene' | 'realm' | 'global'

type RuledScene = Pick<PermissionSubject, 'sceneName' | 'scene' | 'realm'>

/** Which row decides `ty` for a scene: a visit answer, else the first level with a rule. */
function levelInForce(ty: string, visit: VisitAnswer[], rules: Partial<PermissionRules['rules']>): Level | null {
  if (visit.some((v) => v.ty === ty)) return 'visit'
  for (const level of ['scene', 'realm', 'global'] as const) {
    if (rules[level]?.some((r) => r.ty === ty)) return level
  }
  return null
}

export function PermissionsPopover({
  anchor,
  visit,
  triggered,
  inForce,
  rules,
  portables,
  sceneName,
  setRule,
  clearRule,
  resetDefaults,
  onClose
}: {
  /** The sidebar permissions button the popover sits beside. */
  anchor: HTMLElement | null
  visit: VisitAnswer[]
  triggered: TriggeredPermission[]
  /** The permission types acting on the player now. */
  inForce: string[]
  rules: PermissionRules | null
  portables: PortablePermissions[]
  sceneName: string
  setRule: (subject: PermissionSubject, allow: boolean, level: PermissionRuleLevel) => void
  clearRule: (subject: PermissionSubject) => void
  resetDefaults: () => void
  onClose: () => void
}): React.JSX.Element {
  // Centred on the button like the voice popover, then kept on screen as the list grows with the
  // scene's answers and rules.
  const { ref, style } = useRailPopover(anchor, onClose)

  const review = (subject: PermissionSubject, initial?: PermissionRuleLevel, storedOnly?: boolean): void => {
    onClose()
    openPermissionReview(subject, setRule, initial, storedOnly)
  }
  const stored = rules?.rules ?? { scene: [], realm: [], global: [] }
  const sceneHit = (ty: string, level: Level): boolean => triggered.some((t) => t.ty === ty) && levelInForce(ty, visit, stored) === level
  const portableHit = (p: PortablePermissions, ty: string, level: Level): boolean =>
    p.triggered.some((t) => t.ty === ty) && levelInForce(ty, p.visit, { scene: p.rules, global: stored.global }) === level
  const row = (key: string, ty: string, hit: boolean, value: 'Allow' | 'Deny' | 'Ask', onClick: () => void): React.JSX.Element => (
    <button key={key} type="button" className={styles.row} data-hit={hit || undefined} onClick={onClick}>
      {describePermission(ty)}
      <span className={styles.value} data-value={value}>
        {VALUE_LABEL[value]}
      </span>
    </button>
  )
  const ruleSection = (
    title: string,
    scope: 'scene' | 'realm' | 'global',
    items: PermissionRuleItem[],
    of: RuledScene | null,
    hit: (ty: string, level: Level) => boolean
  ): React.JSX.Element | null =>
    items.length === 0 || of == null ? null : (
      <>
        {/* the rules for everywhere are a block of their own, not part of the scene's or a portable's */}
        <div className={scope === 'global' ? styles.title : styles.section}>{title}</div>
        {items.map((r) =>
          row(`${scope}|${r.ty}`, r.ty, hit(r.ty, scope), r.allow, () => {
            const subject: PermissionSubject = { ...of, ty: r.ty, scope, value: r.allow }
            clearRule(subject)
            review(subject, scope)
          })
        )}
      </>
    )
  const visitSection = (answers: VisitAnswer[], hit: (ty: string, level: Level) => boolean): React.JSX.Element | null =>
    answers.length === 0 ? null : (
      <>
        <div className={styles.section}>This visit</div>
        {answers.map(({ allowed, ...of }) =>
          row(`visit|${of.ty}`, of.ty, hit(of.ty, 'visit'), allowed ? 'Allow' : 'Deny', () => {
            const subject: PermissionSubject = { ...of, scope: 'visit', value: allowed ? 'Allow' : 'Deny' }
            clearRule(subject)
            review(subject, 'visit')
          })
        )}
      </>
    )
  /** `of` and its stored `sceneRules`; null until the scene's rules have loaded. */
  const inForceSection = (
    types: string[],
    of: RuledScene | null,
    sceneRules: PermissionRuleItem[],
    hint: string
  ): React.JSX.Element | null =>
    types.length === 0 ? null : (
      <>
        <div className={styles.section}>In force now</div>
        {types.map((ty) => (
          <button
            key={`inForce|${ty}`}
            type="button"
            className={styles.row}
            data-in-force
            disabled={of == null}
            onClick={() => {
              if (of == null) return
              // a rule stored for the scene may already refuse it, from the next visit on
              const value = sceneRules.find((r) => r.ty === ty)?.allow ?? 'Allow'
              // a stored rule only: "This visit" would forget every scene's rule and not end it
              review({ ...of, ty, scope: 'scene', value }, 'scene', true)
            }}
          >
            {describePermission(ty)}
            <span className={styles.value} data-value="Allow">
              active
            </span>
          </button>
        ))}
        <div className={styles.hint}>{hint}</div>
      </>
    )
  const scene = rules == null ? null : { sceneName, scene: rules.scene, realm: rules.realm }
  const listed = portables.filter((p) => p.visit.length + p.rules.length + p.inForce.length > 0)
  const sceneRows = visit.length + stored.scene.length + stored.realm.length
  const resettable = sceneRows + stored.global.length > 0 || listed.some((p) => p.visit.length + p.rules.length > 0)
  const anyTriggered = triggered.length > 0 || portables.some((p) => p.triggered.length > 0)

  return (
    <div ref={ref} className={styles.panel} role="dialog" aria-label="Scene permissions" style={style}>
      <div className={styles.title}>SCENE PERMISSIONS</div>
      <div className={styles.divider} />
      {inForceSection(
        inForce,
        scene,
        stored.scene,
        rules == null ? 'Loading this scene’s rules…' : 'Click one to choose whether this scene may do it, from your next visit.'
      )}
      {inForce.length > 0 && <div className={styles.divider} />}
      {inForce.length === 0 && listed.length === 0 && !resettable ? (
        <div className={styles.empty}>Nothing decided for this scene yet: it asks when it needs a permission.</div>
      ) : null}
      {visitSection(visit, sceneHit)}
      {ruleSection('Saved for this scene', 'scene', stored.scene, scene, sceneHit)}
      {ruleSection('Saved for this realm', 'realm', stored.realm, scene, sceneHit)}
      {listed.map((p, i) => {
        const portable = { sceneName: p.sceneName, scene: p.scene }
        const hit = (ty: string, level: Level): boolean => portableHit(p, ty, level)
        return (
          <Fragment key={p.scene}>
            {(i > 0 || sceneRows > 0) && <div className={styles.divider} />}
            {/* the portable chose its name: the kind keeps it from passing for the scene or a section */}
            <div className={styles.title}>
              {KIND_LABEL[p.kind]}
              {p.sceneName !== '' && `: ${p.sceneName}`}
            </div>
            {inForceSection(p.inForce, portable, p.rules, 'Click one to choose whether it may do it, from the next time it starts.')}
            {visitSection(p.visit, hit)}
            {ruleSection('Saved answers', 'scene', p.rules, portable, hit)}
          </Fragment>
        )
      })}
      {sceneRows + listed.length > 0 && stored.global.length > 0 && <div className={styles.divider} />}
      {ruleSection('Global defaults', 'global', stored.global, scene, (ty, level) => sceneHit(ty, level) || portables.some((p) => portableHit(p, ty, level)))}
      {resettable && (
        <div className={styles.hint}>
          Click one to reset it, then choose again or close.
          {anyTriggered ? ' Highlighted: used this visit.' : ''}
        </div>
      )}
      <div className={styles.divider} />
      <Button appearance="hud"
        variant="ghost"
        size="sm"
        className={styles.reset}
        onClick={() => {
          onClose()
          void showConfirm({
            title: 'Reset permissions?',
            body: 'Every answer you have saved is forgotten, for every scene and realm. Permissions go back to the built-in defaults.',
            confirmLabel: 'Reset'
          }).then((ok) => ok && resetDefaults())
        }}
      >
        Reset to defaults
      </Button>
    </div>
  )
}
