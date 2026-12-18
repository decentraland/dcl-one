// React Settings — a page inside the shared MainMenuShell (consistent top bar with
// Backpack/etc). The shared Settings TitleBar (category sections and the reset) over a two-column grid
// of controls (white dropdown fields / ruby Switch / arrow Slider). Data + actions via the bridge relay
// of BevyApi.getSettings / setSetting.

import {
  Button,
  Dropdown,
  GeneralAudio,
  GeneralChat,
  GeneralControls,
  GeneralFilters,
  GeneralGameplay,
  GeneralGraphics,
  GeneralInfoButton,
  GeneralLobby,
  GeneralOptimize,
  GeneralReset,
  Slider,
  Switch,
  TitleBar,
  Tooltip
} from '@dcl/one-ui'
import { memo, useCallback, useEffect, useId, useMemo, useRef, useSyncExternalStore } from 'react'
import { showConfirm } from '../../design'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { pressedWith, releasePointerFocus } from '../../lib/pressedWith'
import { MainMenuShell } from '../menu/MainMenuShell'
import { NO_STAGE_CHOICE } from '@explorer-core/engine/lobbyStage'
import type { Setting } from '@explorer-core/engine/protocol'
import type { BindingsState, EngineSession, ProfileState, SettingsState } from '../session/useEngineSession'
import { KeyBindingsTab } from './KeyBindingsTab'
import { LobbyStageTab } from './LobbyStageTab'
import { clearAutoTranslate, setAutoTranslateDefault } from '@explorer-core/features/chat/translation'
import { useTranslationPrefs } from '../chat/useTranslation'
import { PING_MODES, clearPingMode, setPingDefault, usePingPrefs, type PingMode } from '../chat/ping'
import { CAN_ASK_BEFORE_LEAVING } from '@hud-host'
import { setAskBeforeLeaving, useAskBeforeLeaving } from './askBeforeLeaving'
import { useAllowedLaunchValues } from './allowedLaunchValues'
import { forgetLaunchValues } from '@explorer-core/lib/launchAllowed'
import styles from './SettingsPanel.module.css'
import { getSettingsTab, setSettingsTab, subscribeSettingsTab } from './settingsTab'

// The Controls tab holds the engine's Controls rows and, in a card of its own under them, the key
// bindings: (action, keys[]) rows from the bindings relay, not numeric engine settings. The tab is
// there whether or not the engine has a Controls category.
const CONTROLS_TAB = 'Controls'
// The HUD's own chat settings (translation, the notification ping) join the engine's in this tab.
const CHAT_TAB = 'Chat'
const LOBBY_TAB = 'Lobby'

// A name with a space or a capital is already written for people (the engine's 'Voice Volume',
// 'VSync'); only an identifier (fps_limit) is turned into words.
function humanize(s: string): string {
  if (/[A-Z ]/.test(s)) return s
  return s.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bFps\b/g, 'FPS')
}

// The reference client's tab row: Graphics, Sounds, Controls, Chat, each with a glyph. The engine's
// other categories follow in its own order.
const TAB_ORDER = ['graphics', 'audio', 'controls', 'chat']
const TAB_LABEL: Record<string, string> = { audio: 'Sounds' }
function tabLabel(category: string): string {
  return TAB_LABEL[category.toLowerCase()] ?? humanize(category)
}
function tabRank(category: string): number {
  const i = TAB_ORDER.indexOf(category.toLowerCase())
  return i < 0 ? TAB_ORDER.length : i
}

// Each tab's shared icon at the title bar's 20px. A category without one (only the engine's General) shows the shared
// sliders icon.
const TAB_ICON: Record<string, typeof GeneralChat> = {
  graphics: GeneralGraphics,
  audio: GeneralAudio,
  controls: GeneralControls,
  chat: GeneralChat,
  gameplay: GeneralGameplay,
  performance: GeneralOptimize,
  lobby: GeneralLobby
}
// A category is a tab: it sounds as one, and a pointer press leaves it unfocused (review.md §7), as the
// Backpack's sections do.
const TAB_PRESS = { 'data-ui-sound': 'tab', onClick: releasePointerFocus } as const
function TabGlyph({ category }: { category: string }): React.JSX.Element {
  const Icon = TAB_ICON[category.toLowerCase()] ?? GeneralFilters
  return <Icon size={20} aria-hidden="true" />
}

// The reference client groups a tab's rows under headings. The engine sends a category and no
// group, so the group is read from the setting's name. One table per category, in the order the
// headings show: a row goes under the first heading whose `match` takes its name, and a row none
// takes goes under the heading without a `match` (the last heading if every one has a `match`), so
// no row is ever left out. A category without a table is one unheaded grid (as the reference's
// Chat tab is).
// The four scene loading rings, which count parcels; their section also holds the switch above them.
const RING_NAMES = '(live scene|near lod|far lod|imposter) ring'
const SCENE_LOADING_ROWS = new RegExp(`^${RING_NAMES}$`, 'i')
const SECTIONS: Record<string, { title: string; match?: RegExp }[]> = {
  graphics: [
    { title: 'Experimental', match: /experimental/i },
    { title: 'General', match: /graphics quality|preset/i },
    { title: 'Display', match: /resolution|fullscreen|window|v[ -]?sync|fps|frame[ -]?rate|monitor/i },
    { title: 'Post Processing', match: /msaa|anti[ -]?alias|\baa\b|hdr|bloom|outline|ssao|occlusion|depth of field|\bdof\b|fog|cel shad/i },
    { title: 'Landscape and Foliage', match: /grass|foliage|landscape|environment/i },
    { title: 'Sun', match: /\bsun\b|\bsky\b/i },
    { title: 'Scene Lighting', match: /light|ambient/i },
    { title: 'Shadows', match: /shadow|^quality$|texture/i },
    { title: 'Other' },
    { title: 'Physics', match: /jiggle|physics|bones/i }
  ],
  audio: [{ title: 'Volume' }, { title: 'Voice Chat & Streams', match: /microphone|\bmic\b|device|mute|^voice[ _]chat$/i }],
  performance: [
    { title: 'General' },
    { title: 'Avatars', match: /avatars/i },
    { title: 'Scene Loading', match: new RegExp(`^(${RING_NAMES}|distant scene rendering)$`, 'i') }
  ],
  controls: [{ title: 'Mouse' }, { title: 'Point At', match: /point|marker/i }]
}
function sections(category: string, items: Setting[]): { title: string | null; items: Setting[] }[] {
  const table = SECTIONS[category.toLowerCase()]
  if (table == null || table.length === 0) return [{ title: null, items }]
  const out = table.map(({ title }) => ({ title, items: [] as Setting[] }))
  const open = table.findIndex((g) => g.match == null)
  const rest = open >= 0 ? open : table.length - 1
  for (const s of items) {
    const name = humanize(s.name)
    const at = table.findIndex((g) => g.match?.test(name) === true)
    out[at >= 0 ? at : rest].items.push(s)
  }
  return out.filter((g) => g.items.length > 0)
}
// The Chat tab's own rows (the ping, auto-translate) need a section to sit in when the engine
// sends no chat setting of its own.
function chatSections(isChat: boolean, groups: { title: string | null; items: Setting[] }[]): typeof groups {
  return isChat && groups.length === 0 ? [{ title: null, items: [] }] : groups
}
// The reference's words for a row the engine names otherwise.
const ROW_LABEL: Record<string, string> = { Language: 'Translate Messages to' }
function rowLabel(s: Setting): string {
  return ROW_LABEL[s.name] ?? humanize(s.name)
}
// A toggle only reads right for an off/on pair; any other pair of names (Everyone / Only friends)
// needs its names on screen, so it is a select like the longer lists.
function isBinary(s: Setting): boolean {
  if (s.namedVariants.length === 2) return s.namedVariants.every((v) => /^(off|on)$/i.test(v.name))
  return s.namedVariants.length === 0 && s.maxValue - s.minValue <= 1 && s.stepSize >= 1
}
// Any named choice is a select, even a lone one: the engine's Microphone lists only System Default
// until the browser reveals the inputs.
function isSelect(s: Setting): boolean {
  return !isBinary(s) && s.namedVariants.length > 0
}
function isSlider(s: Setting): boolean {
  return !isBinary(s) && !isSelect(s)
}
// The engine's Microphone choices follow the devices plugged in. On open the fields render the held
// list first, and the re-read can bring new or renamed choices under the same value.
function sameVariants(a: Setting, b: Setting): boolean {
  return (
    a.namedVariants.length === b.namedVariants.length &&
    a.namedVariants.every((v, i) => v.name === b.namedVariants[i].name && v.description === b.namedVariants[i].description)
  )
}
// Values are f32 widened to f64 on the way over, so 19.95 arrives as 19.950000762939453. Showing
// them at f32's own precision drops the noise, and the trailing zeros with it. Display only.
function formatValue(s: Setting): string {
  // a setting that moves in fractions shows two decimals, as the reference does (1.00, 7000.00)
  if (!Number.isInteger(s.stepSize) && s.stepSize > 0) return s.value.toFixed(2)
  return String(Number(s.value.toPrecision(7)))
}
// A 0..100 level reads as a share, as the reference shows its volumes and its scales. Only that
// range: a scale that runs 0.5 to 2 is a factor, and shows as the number it is.
function isPercent(s: Setting): boolean {
  if (s.minValue !== 0 || s.maxValue !== 100) return false
  return s.category.toLowerCase() === 'audio' || /volume|scale/i.test(s.name)
}
// An enum's description is per variant (the general text plus the selected variant's line), and
// the engine sends every variant's up front: read the selected one so the hint tracks the choice
// without a refetch. The engine writes many descriptions for its own panel, which has no label of
// its own, so they open with the setting's name on a line of its own; the label shows the name here.
function hint(s: Setting): string {
  const text = (s.namedVariants[s.value]?.description ?? s.description).trim()
  const [first, ...rest] = text.split('\n')
  return first.trim().toLowerCase() === s.name.trim().toLowerCase() ? rest.join('\n').trim() : text
}

// What a slider's value reads as beside its label. A scene loading ring counts parcels, and the
// imposter ring's last value has no limit.
function valueText(s: Setting): string {
  if (SCENE_LOADING_ROWS.test(s.name)) {
    if (/^imposter ring$/i.test(s.name) && s.value >= s.maxValue) return 'No limit'
    return `${formatValue(s)} ${s.value === 1 ? 'parcel' : 'parcels'}`
  }
  return `${formatValue(s)}${isPercent(s) ? '%' : ''}`
}
/** A row's title above its control, as the design's SwitchTitle and slider draw it: the info mark after the
 *  title shows the description while the pointer is over it, and a slider's value sits at the other end. The
 *  HUD's tip opens for the pointer alone, so the mark takes no focus: the control itself is described by the text
 *  (`descriptionId`), which a screen reader reads on focus. The dropdown fields draw their own title (the shared
 *  Dropdown's `label` and `help`). */
function FieldHead({ label, description, descriptionId, value }: { label: string; description?: string; descriptionId?: string; value?: string }): React.JSX.Element {
  return (
    <div className={styles.fieldHead}>
      <span className={styles.title}>
        <span className={styles.label}>{label}</span>
        {description ? (
          <Tooltip appearance="hud" label={description} side="bottom" multiline>
            <span className={styles.info} aria-hidden="true">
              <GeneralInfoButton size={18} focusable="false" />
            </span>
          </Tooltip>
        ) : null}
        {description && descriptionId ? (
          <span id={descriptionId} className={styles.srOnly}>
            {description}
          </span>
        ) : null}
      </span>
      {value != null && <span className={styles.value}>{value}</span>}
    </div>
  )
}

/** A dropdown field on the shared Dropdown's `white` variant (the design's dropdown-field). While its list is
 *  open it is a cancel layer, so the engine's Cancel closes the list and not the page. A pointer press that closes
 *  the list (a pick, or the field pressed again) lets the focus go, as the HUD's other controls do: the next key is
 *  the game's, and a focused field would take a letter as typeahead. A keyboard pick keeps the focus. */
function SelectField({
  label,
  value,
  options,
  onChange,
  disabled,
  placeholder,
  help
}: {
  label: string
  value: string | null
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  help?: string
}): React.JSX.Element {
  const listOpen = useRef(false)
  const whileOpen = useCallback((close: () => void) => {
    listOpen.current = true
    const done = registerCancelLayer(close)
    return () => {
      listOpen.current = false
      done()
    }
  }, [])
  const releaseAfterPointer = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (pressedWith(event) !== 'pointer') return
    // the field and its options, not the help button, whose bubble closes when it loses the focus
    if (!(event.target instanceof Element) || event.target.closest('[role="combobox"], [role="option"]') == null) return
    const field = event.currentTarget
    // the list closes as this press's render commits
    setTimeout(() => {
      const focused = document.activeElement
      if (!listOpen.current && focused instanceof HTMLElement && field.contains(focused)) focused.blur()
    })
  }
  return (
    <div className={styles.field} onClick={releaseAfterPointer}>
      <Dropdown
        variant="white"
        label={label}
        value={value}
        options={options}
        onChange={onChange}
        disabled={disabled}
        placeholder={placeholder}
        help={help || undefined}
        helpLabel={`About ${label}`}
        whileOpen={whileOpen}
      />
    </div>
  )
}

// Memoised by value so a settings re-push (new array every change) only re-renders
// the one field that actually changed — keeps the menu snappy over the busy engine.
const SettingField = memo(
  function SettingField({ s, onSet }: { s: Setting; onSet: (name: string, value: number) => void }): React.JSX.Element {
    const description = hint(s)
    const reasonId = useId()
    // A negative value is the engine saying the setting is not known yet (e.g. a server-owned
    // one before the service answers): shown, but not editable. A disabled one shows its value,
    // greyed out. A choice one past the list is a value none of them is (a run's `--fps 1000`):
    // Other.
    const unset = s.value < 0
    const locked = unset || s.disabled
    if (isSelect(s)) {
      const value = String(s.value)
      const known = !unset && s.value < s.namedVariants.length
      return (
        <SelectField
          label={rowLabel(s)}
          value={known ? value : null}
          options={s.namedVariants.map((v, i) => ({ value: String(i), label: v.name }))}
          placeholder={unset ? '' : 'Other'}
          disabled={locked}
          onChange={(v) => onSet(s.name, Number(v))}
          help={description}
        />
      )
    }
    // the row's description, which the info mark shows the pointer, for screen readers
    const describedBy = description ? reasonId : undefined
    const label = rowLabel(s)
    return (
      <div className={styles.field}>
        <FieldHead label={label} description={description} descriptionId={describedBy} value={isSlider(s) ? valueText(s) : undefined} />
        <div className={styles.control}>
          {isBinary(s) ? (
            <Switch appearance="hud" checked={s.value >= 1} disabled={locked} onCheckedChange={(c) => onSet(s.name, c ? 1 : 0)} label={label} labelHidden aria-describedby={describedBy} />
          ) : (
            <Slider arrows variant="pin" value={s.value} min={s.minValue} max={s.maxValue} step={s.stepSize || 1} disabled={locked} onChange={(v) => onSet(s.name, v)} aria-label={label} aria-describedby={describedBy} />
          )}
        </div>
      </div>
    )
  },
  (prev, next) =>
    prev.s.name === next.s.name &&
    prev.s.value === next.s.value &&
    prev.s.disabled === next.s.disabled &&
    sameVariants(prev.s, next.s) &&
    prev.onSet === next.onSet
)

/** The chat settings kept by the HUD rather than the engine: translation (the language is the
 *  engine's Language setting, in the same tab) and the notification ping's default, which a
 *  conversation's own menu can override. */
function PingField(): React.JSX.Element {
  const ping = usePingPrefs()
  return (
    <SelectField
      label="Notification Ping"
      value={ping.default}
      options={PING_MODES.map((m) => ({ value: m.mode, label: m.label }))}
      onChange={(v) => setPingDefault(v as PingMode)}
      help="The sound for a chat line landing in a conversation; each conversation's menu can choose otherwise. Sending a message sounds only on All Messages."
    />
  )
}
function AutoTranslateField(): React.JSX.Element {
  const prefs = useTranslationPrefs()
  return (
      <div className={styles.field}>
        <FieldHead label="Auto-Translate New Conversations" />
        <div className={styles.control}>
          <Switch appearance="hud" checked={prefs.autoDefault} onCheckedChange={setAutoTranslateDefault} label="Auto-Translate New Conversations" labelHidden />
        </div>
      </div>
  )
}

/** The browser's question before Back or a closed tab ends a session, in the Gameplay tab where the
 *  host can ask it. */
function AskBeforeLeavingField(): React.JSX.Element {
  const ask = useAskBeforeLeaving()
  return (
      <div className={styles.field}>
        <FieldHead label="Ask Before Leaving the Page" />
        <div className={styles.control}>
          <Switch appearance="hud" checked={ask} onCheckedChange={setAskBeforeLeaving} label="Ask Before Leaving the Page" labelHidden />
        </div>
      </div>
  )
}

/** The launch values the gate no longer asks about (features/gate/UntrustedLaunchGate.tsx), in the
 *  Gameplay tab while there are any: what they are, and forgetting them so each asks again. */
function AllowedLaunchValuesField(): React.JSX.Element | null {
  const allowed = useAllowedLaunchValues()
  if (allowed.length === 0) return null
  return (
      <div className={styles.field}>
        <FieldHead label="Launch Values You Always Allow" />
        <ul className={styles.allowed} aria-label="Launch values you always allow">
          {allowed.map(([name, value]) => (
            <li key={`${name}=${value}`}>
              {name} = <span className={styles.allowedValue}>{value}</span>
            </li>
          ))}
        </ul>
        <div className={styles.control}>
          <Button appearance="hud" variant="secondary" onClick={forgetLaunchValues}>
            Forget All
          </Button>
        </div>
      </div>
  )
}

type SettingsPanelProps = {
  settings: SettingsState
  bindings: BindingsState
  profile: ProfileState
  lobbyStage: EngineSession['lobbyStage']
} & ({ compact?: undefined; onNavigate: (page: string) => void } | { compact: true; onNavigate?: undefined })

/** `compact`: the body alone, for the lobby's section modal, which owns the close control. */
export function SettingsPanel({ settings, bindings, profile, lobbyStage, compact, onNavigate }: SettingsPanelProps): React.JSX.Element | null {
  const categories = useMemo(
    () => {
      // the engine's own spelling of a category wins over the tab the HUD adds
      const engine = [...new Set(settings.list.map((s) => s.category))]
      const own = [CONTROLS_TAB, CHAT_TAB, LOBBY_TAB].filter((t) => !engine.some((c) => c.toLowerCase() === t.toLowerCase()))
      return [...engine, ...own].sort((a, b) => tabRank(a) - tabRank(b))
    },
    [settings.list]
  )
  // The full page stays mounted while closed, and the tab can be set from outside it.
  const lastTab = useSyncExternalStore(subscribeSettingsTab, getSettingsTab)
  const { refresh } = settings
  // The engine changes settings itself, so each compact open re-reads them.
  useEffect(() => {
    if (compact) refresh()
  }, [compact, refresh])

  if (!settings.open && !compact) return null

  // Opens on Graphics, as the reference does; without it, on the engine's first category.
  const firstTab = categories.find((c) => tabRank(c) === 0) ?? settings.list[0]?.category ?? categories[0]
  // the engine may spell a tab otherwise than the HUD asked for it
  const activeTab = (lastTab != null ? categories.find((c) => c.toLowerCase() === lastTab?.toLowerCase()) : undefined) ?? firstTab
  const items = settings.list.filter((s) => s.category === activeTab)
  const isControls = activeTab.toLowerCase() === CONTROLS_TAB.toLowerCase()
  const isChat = activeTab.toLowerCase() === CHAT_TAB.toLowerCase()
  const isGameplay = activeTab.toLowerCase() === 'gameplay'
  const asksHere = CAN_ASK_BEFORE_LEAVING && isGameplay
  const resetAll = (): void => {
    items.forEach((s) => settings.set(s.name, s.default))
    if (isControls) {
      void showConfirm({
        title: 'Reset key bindings?',
        body: 'All bindings return to their defaults. This cannot be undone.',
        confirmLabel: 'Reset'
      }).then((ok) => ok && bindings.reset())
    }
    if (activeTab === LOBBY_TAB) lobbyStage.set({ preset: NO_STAGE_CHOICE })
    if (asksHere) setAskBeforeLeaving(false)
    // asking every time is the default
    if (isGameplay) forgetLaunchValues()
    if (isChat) {
      setAutoTranslateDefault(false)
      clearAutoTranslate()
      setPingDefault('all')
      clearPingMode()
    }
  }

  const head = (
    <TitleBar
      variant="settings"
      headingLevel={1}
      className={styles.head}
      sectionsLabel="Settings categories"
      sections={categories.map((c) => ({ id: c, label: tabLabel(c), icon: <TabGlyph category={c} />, ...TAB_PRESS }))}
      activeId={activeTab}
      onSelect={setSettingsTab}
      controls={{
        reset: (
          <Button variant="outline" size="md" startIcon={<GeneralReset size={20} />} onClick={resetAll}>
            Reset to default
          </Button>
        )
      }}
    />
  )
  const scroll = (
    <div className={styles.scroll}>
      {activeTab === LOBBY_TAB ? (
        <div className={styles.card} role="group" aria-label="Lobby settings">
          <LobbyStageTab preset={lobbyStage.preset} offered={lobbyStage.offered} onPick={(preset) => lobbyStage.set({ preset })} />
        </div>
      ) : (
        (items.length > 0 || !isControls) && (
          <div className={styles.card} role="group" aria-label={`${tabLabel(activeTab)} settings`}>
            {items.length === 0 && !isChat ? (
              <div className={styles.empty}>No settings available.</div>
            ) : (
              chatSections(isChat, sections(activeTab, items)).map((g, i, all) => (
                <section key={g.title ?? 'all'} className={styles.section}>
                  {g.title != null && <h2 className={styles.sectionTitle}>{g.title}</h2>}
                  <div className={styles.grid}>
                    {isChat && i === 0 && <PingField />}
                    {g.items.map((s) => (
                      <SettingField key={s.name} s={s} onSet={settings.set} />
                    ))}
                    {isChat && i === all.length - 1 && <AutoTranslateField />}
                    {asksHere && i === all.length - 1 && <AskBeforeLeavingField />}
                    {isGameplay && i === all.length - 1 && <AllowedLaunchValuesField />}
                  </div>
                </section>
              ))
            )}
          </div>
        )
      )}
      {isControls && (
        <div className={styles.card} role="group" aria-label="Key bindings">
          <KeyBindingsTab bindings={bindings} />
        </div>
      )}
    </div>
  )

  if (compact) {
    return (
      <div className={`${styles.page} ${styles.compact}`}>
        {head}
        {scroll}
      </div>
    )
  }

  const p = profile.data
  return (
    <MainMenuShell
      active="settings"
      profileName={p?.name}
      profilePicture={p?.picture}
      profileAddress={p?.address}
      profileClaimed={p?.hasClaimedName}
      onNavigate={onNavigate}
      onClose={settings.toggle}
    >
      <div className={styles.page}>
        {head}
        {scroll}
      </div>
    </MainMenuShell>
  )
}
