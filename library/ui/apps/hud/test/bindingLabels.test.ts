import { describe, it, expect, afterEach } from 'vitest'
import type { BindingEntry } from '@explorer-core/engine/protocol'
import {
  bindingsForAction,
  keyHintFor,
  setBindingsSnapshot,
  type BindingsSnapshot
} from '../lib/bindingLabels'
import { applyCapture, conflictsFor } from '../features/settings/KeyBindingsTab'

afterEach(() => setBindingsSnapshot([]))

describe('bindingsForAction and keyHintFor', () => {
  it('indexes both System and Scene variants on arbitrary snapshots without collision', () => {
    const snap: BindingsSnapshot = {
      bindings: [
        [{ System: 'Map' }, ['KeyM']],
        [{ Scene: 'IaPrimary' }, ['KeyE', 'Mouse Left']],
        [{ Scene: 'IaPointer' }, ['Mouse Left']],
        [{ System: 'SharedName' }, ['KeyA']],
        [{ Scene: 'SharedName' }, ['KeyB']]
      ],
      layout: null
    }

    expect(bindingsForAction(snap, { System: 'Map' })).toEqual(['KeyM'])
    expect(bindingsForAction(snap, { Scene: 'IaPrimary' })).toEqual(['KeyE', 'Mouse Left'])
    expect(bindingsForAction(snap, { Scene: 'IaPointer' })).toEqual(['Mouse Left'])
    expect(bindingsForAction(snap, { System: 'SharedName' })).toEqual(['KeyA'])
    expect(bindingsForAction(snap, { Scene: 'SharedName' })).toEqual(['KeyB'])
    expect(bindingsForAction(snap, { System: 'Missing' })).toEqual([])
    expect(bindingsForAction(snap, { Scene: 'Missing' })).toEqual([])

    expect(keyHintFor(snap, 'Map')).toBe('M')
    expect(keyHintFor(snap, { Scene: 'IaPrimary' })).toBe('E')
    expect(keyHintFor(snap, { Scene: 'IaPointer' })).toBeUndefined()
  })

  it('preserves first-match semantics when duplicate action rows appear in a snapshot', () => {
    const snap: BindingsSnapshot = {
      bindings: [
        [{ Scene: 'IaJump' }, ['Space']],
        [{ Scene: 'IaJump' }, ['KeyJ']],
        [{ System: 'Map' }, ['KeyM']],
        [{ System: 'Map' }, ['KeyN']]
      ],
      layout: null
    }

    expect(bindingsForAction(snap, { Scene: 'IaJump' })).toEqual(['Space'])
    expect(bindingsForAction(snap, { System: 'Map' })).toEqual(['KeyM'])
  })

  it('reflects updated snapshots independently across distinct array instances', () => {
    const snapA: BindingsSnapshot = { bindings: [[{ Scene: 'IaForward' }, ['KeyW']]], layout: null }
    const snapB: BindingsSnapshot = { bindings: [[{ Scene: 'IaForward' }, ['ArrowUp']]], layout: null }

    expect(bindingsForAction(snapA, { Scene: 'IaForward' })).toEqual(['KeyW'])
    expect(bindingsForAction(snapB, { Scene: 'IaForward' })).toEqual(['ArrowUp'])
    expect(bindingsForAction(snapA, { Scene: 'IaForward' })).toEqual(['KeyW'])
  })
})

describe('conflictsFor', () => {
  it('detects conflicts across both Scene and System actions in listed order and excludes self', () => {
    const table: BindingEntry[] = [
      [{ Scene: 'IaForward' }, ['KeyW']],
      [{ Scene: 'IaJump' }, ['KeyW', 'Space']],
      [{ System: 'Map' }, ['KeyW']],
      [{ System: 'Places' }, ['KeyP']]
    ]

    expect(conflictsFor(table, { Scene: 'IaForward' }, 'KeyW')).toEqual(['Jump', 'Map'])
    expect(conflictsFor(table, { Scene: 'IaJump' }, 'KeyW')).toEqual(['Move Forward', 'Map'])
    expect(conflictsFor(table, { System: 'Map' }, 'KeyW')).toEqual(['Move Forward', 'Jump'])
    expect(conflictsFor(table, { Scene: 'IaJump' }, 'Space')).toEqual([])
    expect(conflictsFor(table, { System: 'Places' }, 'KeyP')).toEqual([])
  })

  it('exempts Scroll context actions from both reporting and being reported as conflicts', () => {
    const table: BindingEntry[] = [
      [{ System: 'ScrollUp' }, ['MouseWheel Up', 'KeyU']],
      [{ System: 'ScrollDown' }, ['MouseWheel Down']],
      [{ System: 'CameraZoomIn' }, ['MouseWheel Up', 'KeyU']],
      [{ System: 'Map' }, ['KeyU']]
    ]

    expect(conflictsFor(table, { System: 'ScrollUp' }, 'MouseWheel Up')).toEqual([])
    expect(conflictsFor(table, { System: 'ScrollUp' }, 'KeyU')).toEqual([])
    expect(conflictsFor(table, { System: 'CameraZoomIn' }, 'MouseWheel Up')).toEqual([])
    expect(conflictsFor(table, { System: 'CameraZoomIn' }, 'KeyU')).toEqual(['Map'])
    expect(conflictsFor(table, { System: 'Map' }, 'KeyU')).toEqual(['Camera Zoom In'])
  })

  it('a quick emote shares its default digit with the scene action that holds it, without a warning', () => {
    const table: BindingEntry[] = [
      [{ Scene: 'IaAction3' }, ['Digit1']],
      [{ Scene: 'IaAction6' }, ['Digit4']],
      [{ System: 'QuickEmote1' }, ['Numpad1', 'Digit1']],
      [{ System: 'QuickEmote4' }, ['Numpad4', 'Digit4']]
    ]

    expect(conflictsFor(table, { System: 'QuickEmote1' }, 'Digit1')).toEqual([])
    expect(conflictsFor(table, { Scene: 'IaAction3' }, 'Digit1')).toEqual([])
    expect(conflictsFor(table, { System: 'QuickEmote4' }, 'Digit4')).toEqual([])
    expect(conflictsFor(table, { Scene: 'IaAction6' }, 'Digit4')).toEqual([])
  })

  it('a quick emote on any other shared input is a conflict', () => {
    const table: BindingEntry[] = [
      // a scene action moved onto a quick emote's digit
      [{ Scene: 'IaPrimary' }, ['Digit2']],
      [{ System: 'QuickEmote2' }, ['Numpad2', 'Digit2']],
      // a quick emote moved onto another slot's default pair, and onto a scene action's own key
      [{ Scene: 'IaAction5' }, ['Digit3']],
      [{ Scene: 'IaSecondary' }, ['KeyF']],
      [{ System: 'QuickEmote7' }, ['Digit3', 'KeyF']],
      // two system actions
      [{ System: 'QuickEmote5' }, ['Numpad5', 'Digit5']],
      [{ System: 'Map' }, ['Digit5']]
    ]

    expect(conflictsFor(table, { System: 'QuickEmote2' }, 'Digit2')).toEqual(['Primary Action'])
    expect(conflictsFor(table, { Scene: 'IaPrimary' }, 'Digit2')).toEqual(['Quick Emote 2'])
    expect(conflictsFor(table, { System: 'QuickEmote7' }, 'Digit3')).toEqual(['Action 5'])
    expect(conflictsFor(table, { Scene: 'IaAction5' }, 'Digit3')).toEqual(['Quick Emote 7'])
    expect(conflictsFor(table, { System: 'QuickEmote7' }, 'KeyF')).toEqual(['Secondary Action'])
    expect(conflictsFor(table, { System: 'QuickEmote5' }, 'Digit5')).toEqual(['Map'])
    expect(conflictsFor(table, { System: 'Map' }, 'Digit5')).toEqual(['Quick Emote 5'])
  })

  it('ignores unlisted actions and deduplicates repeated inputs on the same action', () => {
    const table: BindingEntry[] = [
      [{ Scene: 'IaAny' }, ['KeyE']],
      [{ System: 'InternalOnly' }, ['KeyE']],
      [{ Scene: 'IaPrimary' }, ['KeyE', 'KeyE']],
      [{ System: 'Events' }, ['KeyE']]
    ]

    expect(conflictsFor(table, { Scene: 'IaPrimary' }, 'KeyE')).toEqual(['Events'])
    expect(conflictsFor(table, { System: 'Events' }, 'KeyE')).toEqual(['Primary Action'])
  })

  it('uses the first matching table row for an action when duplicates exist', () => {
    const table: BindingEntry[] = [
      [{ System: 'Map' }, ['KeyM']],
      [{ System: 'Map' }, ['KeyX']],
      [{ Scene: 'IaJump' }, ['Space']],
      [{ Scene: 'IaJump' }, ['KeyX']],
      [{ System: 'Places' }, ['KeyX']]
    ]

    expect(conflictsFor(table, { System: 'Places' }, 'KeyX')).toEqual([])
  })

  it('reads the table of the call after a rebind makes a new table', () => {
    const table: BindingEntry[] = [
      [{ System: 'Map' }, ['KeyM']],
      [{ System: 'Places' }, ['KeyM']],
      [{ System: 'Events' }, ['KeyE']]
    ]
    expect(conflictsFor(table, { System: 'Map' }, 'KeyM')).toEqual(['Places'])

    // The player gives Places the key of Events.
    const rebound = applyCapture(table, { System: 'Places' }, 0, 'KeyE')
    expect(rebound).not.toBe(table)
    expect(conflictsFor(rebound, { System: 'Map' }, 'KeyM')).toEqual([])
    expect(conflictsFor(rebound, { System: 'Events' }, 'KeyE')).toEqual(['Places'])
    // The table from before the rebind keeps its answers.
    expect(conflictsFor(table, { System: 'Map' }, 'KeyM')).toEqual(['Places'])
    expect(conflictsFor(table, { System: 'Events' }, 'KeyE')).toEqual([])
  })

  it('keeps System and Scene action namespaces distinct during conflict indexing', () => {
    const table: BindingEntry[] = [
      [{ Scene: 'Map' }, ['KeyM']],
      [{ System: 'Map' }, ['KeyK']],
      [{ System: 'IaForward' }, ['KeyK']],
      [{ Scene: 'IaForward' }, ['KeyW']],
      [{ System: 'Places' }, ['KeyK']]
    ]

    expect(conflictsFor(table, { System: 'Map' }, 'KeyK')).toEqual(['Places'])
    expect(conflictsFor(table, { System: 'Places' }, 'KeyK')).toEqual(['Map'])
    expect(conflictsFor(table, { Scene: 'IaForward' }, 'KeyW')).toEqual([])
    expect(conflictsFor(table, { System: 'Map' }, 'KeyM')).toEqual([])
  })
})
