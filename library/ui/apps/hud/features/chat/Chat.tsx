
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChatLine, ChatState, Conversation } from '../session/useEngineSession'
import type { DmUserState, MessageReaction, NearbyMember } from '@explorer-core/engine/protocol'
import { Avatar, ControlButton, Translate, VerifiedBadge } from '../../design'
import { EmojiPicker, useCloseEmojiPanelOnOutsidePress } from './EmojiPicker'
import { EmojiButton } from './EmojiButton'
import { ReactionLane } from './ReactionLane'
import { EmojiSuggestList, emojiSuggestionAt, moveSelection, tokenAtCaret } from './EmojiSuggestList'
import { ChatMenuOpen, ConversationMenu, MENU_LAYER } from './ConversationMenu'
import { HeartIcon } from './ChatIcons'
import { ConversationRail } from './ConversationRail'
import { CommunityHeader } from './CommunityHeader'
import { clearPingMode } from './ping'
import { roleLabel } from '@explorer-core/features/communities/roles'
import { displaySender, isSystem, memberLabel, senderColor, shortAddr, splitName, usePartner } from './chatIdentity'
import { EMOJI_BY_CODE, EMOJI_BY_GLYPH, QUICK_REACTIONS, loadRecents, type Emoji } from './emojiData'
import { MessageText } from './chatText'
import { mentionsMe } from '@explorer-core/features/chat/chatParse'
import { CHAT_REACTIONS_SETTING } from '@explorer-core/features/chat/reactions'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { autoTranslates, clearAutoTranslate, getTranslation, hasTranslatableText, languageName, requestTranslation, showOriginal, type Translation } from '@explorer-core/features/chat/translation'
import { track } from '@explorer-core/lib/analytics'
import { useTranslationPrefs, useTranslations } from './useTranslation'
import { type ChatUser } from './ProfileCardPresentation'
import { openProfileCard } from '../profileCard/ProfileCard'
import { peekProfile, useProfile } from '../session/profileStore'
import { isCancelKey } from '../../lib/bindingLabels'
import { hudInsetRef } from '../../lib/hudInset'
import { displayName, mentionName } from '@explorer-core/engine/mention'
import playersIcon from '../../assets/chat/players.png'
import callIcon from '../../assets/voice/call.png'
import callBlockedIcon from '../../assets/voice/call-blocked.png'
import closeIcon from '../../assets/chat/close-thin.png'
import newTag from '../../assets/chat/new-tag.png'
import arrowLeftIcon from '../../assets/chat/arrow-left.png'
import { callGate } from '../voiceChat/callGate'
import { useOptionalSession } from '../session/SessionContext'
import { CommunityStreamBanner } from './CommunityStreamBanner'
import styles from './Chat.module.css'
import { dmRefusal } from './dmStateCopy'
import { DclLogo, MaskIcon, Switch, Tooltip, VoiceBars } from '@dcl/one-ui'

const MAX_LEN = 500

function lineKey(line: ChatLine): string {
  return line.messageId !== '' ? line.messageId : `${line.sender.toLowerCase()}|${line.ts}`
}

const AUTO_TRANSLATE_RECENT = 20
// How long after the reactions picker closes on its own cancel key a Cancel from the engine is
// taken to be that same press.
const PICKER_CANCEL_PRESS_MS = 300

function TranslationMark({ line, translation, onTranslate, onShowOriginal, onHover }: {
  line: ChatLine
  translation: Translation
  onTranslate: (line: ChatLine) => void
  onShowOriginal: (line: ChatLine, original: boolean) => void
  onHover?: (label: string | null, anchor?: HTMLElement) => void
}): React.JSX.Element | null {
  const ref = useRef<HTMLElement | null>(null)
  const hovered = useRef(false)
  let label: string | null = null
  let lit = false
  let act: (() => void) | null = null
  if (translation.status === 'pending') label = 'Waiting for translation'
  else if (translation.status === 'same' && translation.manual) label = `Already in ${languageName(translation.to)}`
  else if (translation.status === 'failed' && translation.manual) {
    label = "Couldn't translate · Retry"
    act = () => onTranslate(line)
  } else if (translation.status === 'done' && translation.showOriginal) {
    label = 'See translation'
    act = () => onShowOriginal(line, false)
  } else if (translation.status === 'done') {
    label = `${translation.from !== '' ? `From ${languageName(translation.from)}` : 'Translated'} · See original`
    lit = true
    act = () => onShowOriginal(line, true)
  }
  // The state can change under the pointer (a click, a translation arriving): the tooltip follows,
  // and goes with the icon.
  useEffect(() => {
    if (!hovered.current) return
    if (label != null && ref.current != null) onHover?.(label, ref.current)
    else {
      hovered.current = false
      onHover?.(null)
    }
  }, [label, onHover])
  useEffect(() => () => {
    if (hovered.current) onHover?.(null)
  }, [onHover])
  if (label == null) return null
  const hover = {
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      hovered.current = true
      onHover?.(label, e.currentTarget)
    },
    onMouseLeave: () => {
      hovered.current = false
      onHover?.(null)
    }
  }
  const className = `${styles.translationMark} ${lit ? styles.translationLit : ''}`.trim()
  return act == null ? (
    <span ref={(el) => { ref.current = el }} className={className} role="img" aria-label={label} {...hover}>
      <Translate size={12} />
    </span>
  ) : (
    <button ref={(el) => { ref.current = el }} type="button" className={className} aria-label={label} onClick={act} {...hover}>
      <Translate size={12} />
    </button>
  )
}

type Suggestions =
  | { kind: 'emoji'; items: Emoji[]; start: number; end: number; sel: number }
  | { kind: 'mention'; items: NearbyMember[]; start: number; end: number; sel: number }

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
}

function dayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

function formatDay(ts: number): string {
  const key = dayKey(ts)
  const now = Date.now()
  if (key === dayKey(now)) return 'Today'
  if (key === dayKey(now - 86_400_000)) return 'Yesterday'
  const d = new Date(ts)
  const weekday = d.toLocaleDateString('en-US', { weekday: 'short' })
  const month = d.toLocaleDateString('en-US', { month: 'short' })
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `, ${d.getFullYear()}`
  return `${weekday}, ${d.getDate()} ${month}${year}`
}

function CharRing({ len }: { len: number }): React.JSX.Element {
  const pct = Math.min(1, len / MAX_LEN)
  const r = 9
  const circ = 2 * Math.PI * r
  const color = pct >= 0.8 ? 'var(--brand)' : pct >= 0.5 ? 'var(--counter-half)' : 'var(--green)'
  return (
    <svg className={styles.ring} width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
      <circle cx="11" cy="11" r={r} fill="none" stroke="var(--ink-65)" strokeWidth="2" />
      <circle
        cx="11"
        cy="11"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeDasharray={circ}
        strokeDashoffset={circ * (1 - pct)}
        transform="rotate(-90 11 11)"
      />
    </svg>
  )
}

export function DaySeparator({ ts }: { ts: number }): React.JSX.Element {
  return (
    <div className={styles.dayRow}>
      <span className={styles.dayPill}>{formatDay(ts)}</span>
    </div>
  )
}

function NewSeparator(): React.JSX.Element {
  return (
    <div className={styles.newRow} role="separator" aria-label="New messages">
      <img className={styles.newTag} src={newTag} alt="" />
    </div>
  )
}

const MSG_STYLES = { url: styles.url, mention: styles.mention, location: styles.location, world: styles.world, bold: styles.bold, italic: styles.italic }

export function reactionLabel(reaction: MessageReaction, me?: string): string {
  const mine = me?.toLowerCase()
  const others = reaction.from.filter((f) => f !== mine).map((f) => {
    const p = peekProfile(f)
    return p?.name != null && p.name !== '' ? displayName(p.name, f, p.hasClaimedName) : shortAddr(f)
  })
  const MAX_NAMES = 10
  const names = others.length > MAX_NAMES ? [...others.slice(0, MAX_NAMES), `${others.length - MAX_NAMES} more`] : others
  if (mine != null && reaction.from.includes(mine)) names.push('you')
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '')
  const code = EMOJI_BY_GLYPH.get(reaction.emoji)?.expression
  return code != null ? `${who} reacted with ${code}` : `${who} reacted`
}

function ReactionPills({
  line,
  me,
  onToggle,
  onHover
}: {
  line: ChatLine
  me?: string
  onToggle: (line: ChatLine, emoji: string) => void
  onHover?: (label: string | null, pill?: HTMLElement) => void
}): React.JSX.Element | null {
  if (line.reactions == null || line.reactions.length === 0) return null
  const mine = me?.toLowerCase()
  return (
    <div className={styles.reactions}>
      {line.reactions.map((r) => (
        <button
          key={r.emoji}
          type="button"
          className={`${styles.pill} ${mine != null && r.from.includes(mine) ? styles.pillOwn : ''}`.trim()}
          aria-label={reactionLabel(r, me)}
          onClick={() => {
            onHover?.(null)
            onToggle(line, r.emoji)
          }}
          onMouseEnter={(e) => onHover?.(reactionLabel(r, me), e.currentTarget)}
          onMouseLeave={() => onHover?.(null)}
        >
          <span className={styles.pillEmoji}>{r.emoji}</span>
          {r.from.length}
        </button>
      ))}
    </div>
  )
}

function PillTip({ label, top, center }: { label: string; top: number; center: number }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [left, setLeft] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    const panel = el?.offsetParent as HTMLElement | null
    if (el == null || panel == null) return
    const EDGE = 4
    setLeft(Math.min(Math.max(center - el.offsetWidth / 2, EDGE), panel.offsetWidth - el.offsetWidth - EDGE))
  }, [label, center])
  return (
    <div ref={ref} className={styles.pillTip} role="tooltip" style={{ top, left: left ?? center, visibility: left == null ? 'hidden' : undefined }}>
      {label}
    </div>
  )
}

export const ChatBubble = memo(function ChatBubble({
  line,
  members = [],
  me,
  onOpenProfile,
  onLocation,
  onVisitWorld,
  onOpenUrl,
  onReact,
  onToggleReaction,
  onReactionHover,
  reacting = false,
  arrive = false,
  translation,
  onTranslate,
  onShowOriginal,
  onTranslationHover
}: {
  line: ChatLine
  translation?: Translation
  onTranslate?: (line: ChatLine) => void
  onShowOriginal?: (line: ChatLine, original: boolean) => void
  onTranslationHover?: (label: string | null, anchor?: HTMLElement) => void
  arrive?: boolean
  onReact?: (line: ChatLine, anchor: HTMLElement) => void
  onToggleReaction?: (line: ChatLine, emoji: string) => void
  onReactionHover?: (label: string | null, pill?: HTMLElement) => void
  reacting?: boolean
  members?: NearbyMember[]
  me?: { address?: string; name?: string; hasClaimedName?: boolean } | null
  onOpenProfile?: (user: ChatUser, x: number, y: number) => void
  onLocation?: (x: number, y: number) => void
  onVisitWorld?: (name: string) => void
  onOpenUrl?: (url: string) => void
}): React.JSX.Element {
  const known = useProfile(line.sender)
  const system = isSystem(line.sender)
  const own = !system && me?.address != null && me.address.toLowerCase() === line.sender.toLowerCase()
  const name = known?.name != null && known.name !== '' ? displayName(known.name, line.sender, known.hasClaimedName) : displaySender(line.sender)
  const picture = known?.picture
  const color = senderColor(line.sender, name)
  const { base, tag } = splitName(name)
  const claimed = system || known?.hasClaimedName === true
  const sender: ChatUser = { address: line.sender, name, picture }
  const highlight = !own && mentionsMe(line.message, me ?? null)
  const clickable = !own && !system && onOpenProfile != null
  const reactable = !system && line.messageId !== '' && onReact != null
  const translatable = useMemo(() => !system && !own && hasTranslatableText(line.message), [system, own, line.message])
  const text = translation?.status === 'done' && !translation.showOriginal ? translation.text : line.message

  const openSender = (e: React.MouseEvent): void => {
    if (e.type === 'contextmenu') e.preventDefault()
    onOpenProfile?.(sender, e.clientX, e.clientY)
  }
  const onMention = (address: string, mname: string, e: React.MouseEvent): void => {
    if (e.type === 'contextmenu') e.preventDefault()
    const m = peekProfile(address)
    onOpenProfile?.({ address, name: m?.name ?? `@${mname}`, picture: m?.picture }, e.clientX, e.clientY)
  }

  const avatar = system ? (
    <DclLogo size={28} className={styles.systemAvatar} />
  ) : (
    <Avatar src={picture} name={name} color={color} size={28} framed className={styles.avatar} />
  )
  const nameRow = (
    <>
      {base}
      {!claimed && tag && <span className={styles.tag}>{tag}</span>}
      {claimed && <VerifiedBadge size={14} className={styles.badge} />}
    </>
  )

  return (
    <div className={`${styles.entry} ${own ? styles.own : ''} ${arrive ? styles.arrive : ''}`.trim()}>
      {clickable ? (
        <button type="button" className={styles.avatarBtn} aria-label={`View ${base}`} data-ui-sound="press" onClick={openSender} onContextMenu={openSender}>
          {avatar}
        </button>
      ) : (
        <span className={styles.avatarBtn}>{avatar}</span>
      )}
      <div className={`${styles.bubble} ${highlight ? styles.mentionMe : ''}`.trim()}>
        <div className={styles.content}>
          {clickable ? (
            <button type="button" className={styles.name} style={{ color }} data-ui-sound="press" onClick={openSender} onContextMenu={openSender}>
              {nameRow}
            </button>
          ) : (
            <span className={styles.name} style={{ color }}>
              {nameRow}
            </span>
          )}
          <span className={styles.text}>
            <MessageText text={text} members={members} styles={MSG_STYLES} onMention={onMention} onLocation={(x, y) => onLocation?.(x, y)} onWorld={onVisitWorld} onUrl={onOpenUrl} />
          </span>
          <span className={styles.time}>
            {formatTime(line.ts)}
            {translation != null && onTranslate != null && onShowOriginal != null && (
              <TranslationMark line={line} translation={translation} onTranslate={onTranslate} onShowOriginal={onShowOriginal} onHover={onTranslationHover} />
            )}
          </span>
          {onToggleReaction != null && <ReactionPills line={line} me={me?.address} onToggle={onToggleReaction} onHover={onReactionHover} />}
        </div>
        <span className={styles.spacer} aria-hidden="true" />
      </div>
      {translatable && onTranslate != null && (translation == null || translation.status === 'failed') && (
        <button type="button" className={styles.translateBtn} aria-label="Translate" title="Translate" data-ui-sound="press" onClick={() => onTranslate(line)}>
          <Translate size={16} />
        </button>
      )}
      {reactable && (
        <button
          type="button"
          className={`${styles.reactBtn} ${reacting ? styles.reactBtnOn : ''}`.trim()}
          aria-label="React"
          aria-pressed={reacting}
          data-ui-sound="soft"
          onClick={(e) => onReact(line, e.currentTarget)}
        />
      )}
    </div>
  )
})

function ReactionBar({
  line,
  me,
  label = 'React',
  className = '',
  style,
  onPick,
  onMore,
  children
}: {
  line?: ChatLine
  me?: string
  label?: string
  className?: string
  style?: React.CSSProperties
  onPick: (emoji: string) => void
  onMore: () => void
  children?: React.ReactNode
}): React.JSX.Element {
  const MAX_RECENT = 3
  const recent = useMemo(
    () =>
      loadRecents()
        .map((c) => EMOJI_BY_CODE.get(c)?.emoji)
        .filter((e): e is string => e != null && !QUICK_REACTIONS.includes(e))
        .slice(0, MAX_RECENT),
    []
  )
  const mine = me?.toLowerCase()
  const isMine = (emoji: string): boolean => mine != null && (line?.reactions?.find((r) => r.emoji === emoji)?.from.includes(mine) ?? false)
  const item = (emoji: string): React.JSX.Element => (
    <button
      key={emoji}
      type="button"
      className={`${styles.barEmoji} ${isMine(emoji) ? styles.barEmojiOn : ''}`.trim()}
      title={EMOJI_BY_GLYPH.get(emoji)?.expression}
      data-ui-sound="press"
      onClick={() => onPick(emoji)}
    >
      {emoji}
    </button>
  )
  return (
    <div className={`${styles.reactionBar} ${className}`.trim()} style={style} role="dialog" aria-label={label}>
      {children}
      <div className={styles.barRow}>
        {QUICK_REACTIONS.map(item)}
        {recent.length > 0 && <span className={styles.barDivider} aria-hidden="true" />}
        {recent.map(item)}
        <button type="button" className={styles.barMore} aria-label="More emoji" onClick={onMore}>
          +
        </button>
      </div>
    </div>
  )
}

function ScreenReactionsSwitch(): React.JSX.Element | null {
  const settings = useOptionalSession()?.settings
  const load = settings?.load
  useEffect(() => load?.(), [load])
  const setting = settings?.list.find((s) => s.name === CHAT_REACTIONS_SETTING)
  if (settings == null || setting == null) return null
  return (
    <div className={styles.barOptions}>
      <span aria-hidden="true">Chat Reactions</span>
      <Switch
        appearance="hud"
        size="sm"
        checked={setting.value >= 1}
        disabled={setting.value < 0 || setting.disabled}
        label="Chat Reactions"
        labelHidden
        onCheckedChange={(on) => settings.set(CHAT_REACTIONS_SETTING, on ? 1 : 0)}
      />
    </div>
  )
}

function MemberName({ member }: { member: NearbyMember }): React.JSX.Element {
  const known = useProfile(member.address)
  const { base, tag } = splitName(memberLabel(member))
  const claimed = member.name.trim() !== '' && (member.claimed ?? known?.hasClaimedName === true)
  return (
    <span className={styles.memberName} style={{ color: senderColor(member.address, memberLabel(member)) }}>
      {base}
      {!claimed && tag && <span className={styles.memberTag}>{tag}</span>}
      {claimed && <VerifiedBadge size={14} className={styles.badge} />}
    </span>
  )
}

export function MemberRow({
  member,
  role,
  speaking = false,
  onOpen
}: {
  member: NearbyMember
  role?: string
  speaking?: boolean
  onOpen?: (user: ChatUser, x: number, y: number) => void
}): React.JSX.Element {
  const { base } = splitName(memberLabel(member))
  const color = senderColor(member.address, memberLabel(member))
  const user: ChatUser = { address: member.address, name: memberLabel(member), picture: member.picture }
  const open = (e: React.MouseEvent): void => {
    if (e.type === 'contextmenu') e.preventDefault()
    onOpen?.(user, e.clientX, e.clientY)
  }
  const openFromKey = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    onOpen?.(user, r.right, r.top)
  }
  return (
    <div className={styles.memberRow} role="button" tabIndex={0} aria-label={`View ${base}`} onClick={open} onContextMenu={open} onKeyDown={openFromKey}>
      <Avatar src={member.picture} name={base} color={color} size={40} framed status="online" dotPosition="top" />
      <div className={styles.memberInfo}>
        <MemberName member={member} />
        <span className={styles.memberStatus}>
          {speaking ? (
            <>
              <VoiceBars /> Speaking
            </>
          ) : (
            roleLabel(role) ?? 'Online'
          )}
        </span>
      </div>
    </div>
  )
}

type MemberEntry = NearbyMember & { role?: string }

function MembersOverlay({
  title = 'Nearby',
  empty,
  members,
  speaking,
  onOpen,
  onBack,
  onClose
}: {
  title?: string
  empty?: string
  members: MemberEntry[]
  speaking: ReadonlySet<string>
  onOpen: (user: ChatUser, x: number, y: number) => void
  onBack: () => void
  onClose: () => void
}): React.JSX.Element {
  return (
    <div className={styles.membersPanel}>
      <header className={`${styles.nav} ${styles.membersHeader}`}>
        <ControlButton variant="dark" aria-label="Back" autoFocus onClick={onBack}>
          <MaskIcon src={arrowLeftIcon} size={12} className={styles.backIcon} />
        </ControlButton>
        <span className={styles.navTitle} title={title}>{title}&nbsp; -</span>
        <span className={styles.membersCount}>
          <MaskIcon src={playersIcon} size={16} />
          <span className={styles.countNum}>{members.length}</span> Online
        </span>
        <ControlButton variant="dark" className={styles.close} aria-label="Close chat" onClick={onClose} data-ui-sound="soft">
          <MaskIcon src={closeIcon} size={10} />
        </ControlButton>
      </header>
      <div className={styles.membersList}>
        {members.length === 0 ? (
          <div className={empty != null ? styles.empty : styles.srOnly}>{empty ?? 'No one nearby'}</div>
        ) : (
          members.map((m) => <MemberRow key={m.address} member={m} role={m.role} speaking={speaking.has(m.address.toLowerCase())} onOpen={onOpen} />)
        )}
      </div>
    </div>
  )
}

const SETTINGS_LINK = 'DM settings'

function BlockedInput({ state, onSettings }: { state: Exclude<DmUserState, 'connected'>; onSettings?: () => void }): React.JSX.Element {
  const copy = dmRefusal(state, 'message')
  const [before, after] = copy.split(SETTINGS_LINK)
  const linked = state === 'privateMessagesBlockedByOwnUser' && onSettings && after != null
  return (
    <div className={`${styles.input} ${styles.blocked}`} role="status">
      {linked ? (
        <>
          {before}
          <button type="button" className={styles.blockedLink} onClick={onSettings}>
            {SETTINGS_LINK}
          </button>
          {after}
        </>
      ) : (
        copy
      )}
    </div>
  )
}

function DmHeader({ conversation, onClose, onDelete, onOpenProfile }: {
  conversation: Conversation
  onClose: () => void
  onDelete: () => void
  onOpenProfile: (user: ChatUser, x: number, y: number) => void
}): React.JSX.Element {
  const { name, picture, claimed, color } = usePartner(conversation.address)
  const { base, tag } = splitName(name)
  const status = conversation.state == null ? 'Checking…' : conversation.online ? 'Online' : 'Offline'
  const session = useOptionalSession()
  const gate = session == null ? null : callGate(session.voiceChat.state, conversation, session.profile.data?.isGuest === true)
  return (
    <header className={styles.nav}>
      <button
        type="button"
        className={`${styles.navLeft} ${styles.dmPartner}`}
        aria-label={`View ${base}`}
        onClick={(e) => onOpenProfile({ address: conversation.address, name, picture }, e.clientX, e.clientY)}
      >
        <Avatar src={picture} name={name} color={color} size={28} framed className={styles.channelIcon} />
        <span className={styles.dmNames}>
          <span className={styles.navTitle} style={{ color }}>
            {base}
            {!claimed && tag && <span className={styles.tag}>{tag}</span>}
            {claimed && <VerifiedBadge size={14} className={styles.badge} />}
          </span>
          <span className={`${styles.dmStatus} ${conversation.online ? styles.dmOnline : ''}`.trim()}>{status}</span>
        </span>
      </button>
      <div className={styles.navRight}>
        {session != null && gate != null && (
          <Tooltip appearance="hud" label={gate.allowed ? 'Call' : gate.reason} side="bottom" multiline={!gate.allowed}>
            <ControlButton
              variant="faint"
              aria-label="Call"
              aria-disabled={!gate.allowed}
              onClick={() => {
                if (gate.allowed) session.voiceChat.act({ op: 'startPrivateCall', address: conversation.address })
              }}
            >
              <MaskIcon src={gate.allowed ? callIcon : callBlockedIcon} size={18} />
            </ControlButton>
          </Tooltip>
        )}
        <ConversationMenu
          channel={conversation.address}
          entries={[
            { label: 'Delete Chat History', danger: true, onClick: onDelete },
            { label: 'Close conversation', onClick: onClose }
          ]}
        />
      </div>
    </header>
  )
}

export function Chat({
  chat,
  hidden = false,
  me,
  onTeleport,
  onVisitWorld,
  onOpenUrl,
  onOpenSettings
}: {
  chat: ChatState
  hidden?: boolean
  me?: { address?: string; name?: string; hasClaimedName?: boolean } | null
  onTeleport?: (x: number, y: number) => void
  onVisitWorld?: (name: string) => void
  onOpenUrl?: (url: string) => void
  onOpenSettings?: () => void
}): React.JSX.Element | null {
  const [draft, setDraft] = useState('')
  const [picker, setPicker] = useState(false)
  const [showMembers, setShowMembers] = useState(false)
  const [sug, setSug] = useState<Suggestions | null>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [within, setWithin] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el
    return hudInsetRef(el)
  }, [])
  const [reacting, setReacting] = useState<{ kind: 'line'; line: ChatLine; top: number } | { kind: 'situational' } | null>(null)
  const [reactPicker, setReactPicker] = useState(false)
  const reactPickerRef = useRef(reactPicker)
  reactPickerRef.current = reactPicker
  const pickerCancelledAt = useRef(-Infinity)
  const reactRef = useRef<HTMLDivElement>(null)
  const heartRef = useRef<HTMLSpanElement>(null)
  const [pillTip, setPillTip] = useState<{ label: string; top: number; center: number } | null>(null)
  const pillTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const open = chat.open
  const [cardOpen, setCardOpen] = useState(false)
  const active = open && (hovered || focused || within || menuOpen || picker || cardOpen || reacting != null)
  const bare = !active // collapsed or idle-open → borderless translucent input only
  // `within` is where the focus is, read from the document, not kept from focus and blur events: a
  // focused control that unmounts (the members list's Back, a menu entry that closes its menu, a
  // rail tab's close, the panel itself going away) fires no blur. Read again whenever the focus or
  // the pointer does something, once more after the handlers of a click or a key have changed the
  // tree, and when the view under the focus changes.
  const syncWithin = useCallback(() => {
    const at = document.activeElement
    const root = rootRef.current
    setWithin(at != null && at !== document.body && ((root?.contains(at) ?? false) || at.closest(`[${MENU_LAYER}]`) != null))
  }, [])
  useEffect(() => {
    let later: ReturnType<typeof setTimeout> | null = null
    const check = (): void => {
      syncWithin()
      if (later != null) clearTimeout(later)
      later = setTimeout(() => {
        later = null
        syncWithin()
      }, 0)
    }
    const events = ['focusin', 'pointerdown', 'click', 'keyup'] as const
    for (const name of events) document.addEventListener(name, check)
    return () => {
      for (const name of events) document.removeEventListener(name, check)
      if (later != null) clearTimeout(later)
    }
  }, [syncWithin])
  useEffect(syncWithin, [syncWithin, open, hidden, chat.channel, showMembers, picker, cardOpen, reacting])
  useEffect(() => chat.setActive(active), [active, chat.setActive])
  const conversation = chat.channel === 'Nearby' ? null : (chat.conversations.find((c) => c.address === chat.channel) ?? null)
  const community = chat.channel === 'Nearby' ? null : (chat.communities.find((c) => c.key === chat.channel) ?? null)
  const hasRail = open
  const communityMembers = community?.members
  const communityPeople = useMemo(
    (): MemberEntry[] => (communityMembers ?? []).map((m) => ({ address: m.address, name: m.name, picture: m.picture, claimed: m.hasClaimedName, role: m.role })),
    [communityMembers]
  )
  const state = conversation?.state ?? community?.state ?? null
  const blockedState = state != null && state !== 'connected' ? state : null

  const lastId = chat.messages.length > 0 ? chat.messages[chat.messages.length - 1].id : -Infinity
  const liveFrom = useRef(lastId + 1)
  useEffect(() => {
    if (open) liveFrom.current = lastId + 1
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const rows = useMemo(() => {
    const out: ({ kind: 'day'; ts: number; id: string } | { kind: 'msg'; line: ChatLine })[] = []
    let prev = ''
    for (const line of chat.messages) {
      const key = dayKey(line.ts)
      if (key !== prev) {
        out.push({ kind: 'day', ts: line.ts, id: `day-${key}` })
        prev = key
      }
      out.push({ kind: 'msg', line })
    }
    return out
  }, [chat.messages])

  useEffect(() => {
    if (!open) return
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [open, active])

  // A new message only auto-scrolls if the user was already near the bottom — otherwise it
  // would yank them away from history they scrolled up to read. Tracked via a live `scroll`
  // listener (not recomputed at message time) so a burst of several messages landing in one
  // React batch — which only re-renders once — still checks the position from just before the
  // burst, not the cumulative jump the batch itself causes.
  const NEAR_BOTTOM_PX = 80
  const nearBottomRef = useRef(true)
  const [unread, setUnread] = useState(0)
  const [newFrom, setNewFrom] = useState<number | null>(null)
  const [shownUnread, setShownUnread] = useState(0)
  useEffect(() => {
    if (unread > 0) setShownUnread(unread)
  }, [unread])
  const seenId = useRef(lastId)
  const heightBefore = useRef(0)
  useEffect(() => {
    seenId.current = lastId
    liveFrom.current = lastId + 1
    setUnread(0)
    setNewFrom(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.channel])
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const onScroll = (): void => {
      nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
      if (nearBottomRef.current) setUnread(0)
    }
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [open])
  useEffect(() => {
    if (open) return
    setUnread(0)
    setNewFrom(null)
    nearBottomRef.current = true
  }, [open])
  useEffect(() => {
    if (!active && unread === 0) setNewFrom(null)
  }, [active, unread])
  const lastSender = chat.messages.length > 0 ? chat.messages[chat.messages.length - 1].sender : ''
  const lastIsOwn = me?.address != null && lastSender.toLowerCase() === me.address.toLowerCase()
  useEffect(() => {
    const fresh = chat.messages.filter((l) => l.id > seenId.current)
    seenId.current = lastId
    if (!open) return
    const el = listRef.current
    // Judge "was at the bottom" against the height before these lines arrived: the list can grow
    // without a scroll event, which would leave nearBottomRef stale.
    const before = heightBefore.current
    if (el) heightBefore.current = el.scrollHeight
    const wasAtBottom = el != null && (nearBottomRef.current || before - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX)
    if (el && (wasAtBottom || lastIsOwn)) {
      el.scrollTop = el.scrollHeight
      nearBottomRef.current = true
      if (lastIsOwn) {
        setUnread(0)
        setNewFrom(null)
      }
      return
    }
    const mine = me?.address?.toLowerCase()
    const others = fresh.filter((l) => l.sender.toLowerCase() !== mine)
    if (others.length === 0) return
    setUnread((n) => n + others.length)
    setNewFrom((id) => id ?? others[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.messages, open])
  const scrollToBottom = (): void => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }

  const focusedFor = useRef({ open, tick: chat.focusTick })
  useEffect(() => {
    const prev = focusedFor.current
    focusedFor.current = { open, tick: chat.focusTick }
    if (open && (!prev.open || prev.tick !== chat.focusTick)) inputRef.current?.focus()
  }, [open, chat.focusTick])

  useEffect(() => {
    if (!active) setShowMembers(false)
  }, [active])

  const openIfClosed = (): void => {
    if (!chat.open) chat.toggle()
  }

  const openProfile = useCallback((user: ChatUser, x: number, y: number): void => {
    setCardOpen(true)
    openProfileCard(user.address, x, y, { onClose: () => setCardOpen(false) })
  }, [])
  const handlers = useRef({ onTeleport, onVisitWorld, onOpenUrl })
  useEffect(() => {
    handlers.current = { onTeleport, onVisitWorld, onOpenUrl }
  })
  const teleport = useCallback((x: number, y: number) => handlers.current.onTeleport?.(x, y), [])
  const visitWorld = useCallback((name: string) => handlers.current.onVisitWorld?.(name), [])
  const hasVisitWorld = onVisitWorld != null
  const openUrl = useCallback((url: string) => handlers.current.onOpenUrl?.(url), [])
  const hasOpenUrl = onOpenUrl != null

  const chatRef = useRef(chat)
  chatRef.current = chat
  const meAddress = me?.address
  const toggleReaction = useCallback(
    (line: ChatLine, emoji: string) => {
      const mine = meAddress?.toLowerCase()
      const users = line.reactions?.find((r) => r.emoji === emoji)?.from ?? []
      const remove = mine != null && users.includes(mine)
      if (remove) chatRef.current.react(line.messageId, emoji, true)
      else chatRef.current.react(line.messageId, emoji, false, users.some((address) => address !== mine))
    },
    [meAddress]
  )
  const translationPrefs = useTranslationPrefs()
  const translations = useTranslations()
  const target = translationPrefs.language
  const autoTranslate = autoTranslates(translationPrefs, chat.channel)
  const nearbyAuto = autoTranslates(translationPrefs, 'Nearby')
  useEffect(() => {
    const mine = meAddress?.toLowerCase()
    const auto = (lines: ChatLine[]): void => {
      for (const line of lines.slice(-AUTO_TRANSLATE_RECENT)) {
        if (isSystem(line.sender) || line.sender.toLowerCase() === mine || !hasTranslatableText(line.message)) continue
        requestTranslation(lineKey(line), line.message, target, false)
      }
    }
    if (autoTranslate) auto(chat.messages)
    if (nearbyAuto && chat.channel !== 'Nearby') auto(chat.nearby)
  }, [autoTranslate, nearbyAuto, chat.messages, chat.nearby, chat.channel, target, meAddress])
  const autoWas = useRef(new Map<string, boolean>())
  useEffect(() => {
    const follow = (channel: string, auto: boolean, lines: ChatLine[]): void => {
      const was = autoWas.current.get(channel)
      autoWas.current.set(channel, auto)
      if (was == null || was === auto) return
      for (const line of lines) showOriginal(lineKey(line), target, !auto)
    }
    follow(chat.channel, autoTranslate, chat.messages)
    if (chat.channel !== 'Nearby') follow('Nearby', nearbyAuto, chat.nearby)
  }, [autoTranslate, nearbyAuto, chat.channel, chat.messages, chat.nearby, target])
  const bubbled = useRef(new Map<string, string>())
  useEffect(() => {
    if (!nearbyAuto) return
    const recent = chat.nearby.slice(-AUTO_TRANSLATE_RECENT).filter((l) => l.messageId !== '')
    const ids = new Set(recent.map((l) => l.messageId))
    for (const id of bubbled.current.keys()) if (!ids.has(id)) bubbled.current.delete(id)
    for (const line of recent) {
      const t = getTranslation(lineKey(line), target)
      if (t?.status !== 'done' || bubbled.current.get(line.messageId) === target) continue
      bubbled.current.set(line.messageId, target)
      chatRef.current.bubbleText(line.sender, line.messageId, t.text)
    }
  }, [nearbyAuto, chat.nearby, target, translations])
  const translateLine = useCallback((line: ChatLine) => {
    track('translate_message_manually', { language_chosen: languageName(target) })
    requestTranslation(lineKey(line), line.message, target, true)
  }, [target])
  const showLineOriginal = useCallback((line: ChatLine, original: boolean) => {
    if (original) track('see_original_message')
    showOriginal(lineKey(line), target, original)
  }, [target])
  const BAR_HEIGHT = 40
  const BAR_GAP = 4
  const openReactionBar = useCallback((line: ChatLine, anchor: HTMLElement) => {
    const root = rootRef.current
    if (root == null) return
    setPicker(false)
    setReactPicker(false)
    setReacting((current) => {
      if (current?.kind === 'line' && current.line.id === line.id) return null
      const box = root.getBoundingClientRect()
      const scale = root.offsetWidth > 0 ? box.width / root.offsetWidth : 1
      const at = anchor.getBoundingClientRect()
      const above = (at.top - box.top) / scale - BAR_HEIGHT - BAR_GAP
      const top = above >= 0 ? above : (at.bottom - box.top) / scale + BAR_GAP
      return { kind: 'line', line, top }
    })
  }, [])
  const TOOLTIP_DELAY_MS = 300
  const TOOLTIP_GAP = 6
  const hoverReaction = useCallback((label: string | null, pill?: HTMLElement) => {
    if (pillTimer.current != null) clearTimeout(pillTimer.current)
    pillTimer.current = null
    const root = rootRef.current
    if (label == null || pill == null || root == null) {
      setPillTip(null)
      return
    }
    pillTimer.current = setTimeout(() => {
      const box = root.getBoundingClientRect()
      const scale = root.offsetWidth > 0 ? box.width / root.offsetWidth : 1
      const at = pill.getBoundingClientRect()
      setPillTip({ label, top: (at.top - box.top) / scale - TOOLTIP_GAP, center: (at.left + at.width / 2 - box.left) / scale })
    }, TOOLTIP_DELAY_MS)
  }, [])
  useEffect(() => () => {
    if (pillTimer.current != null) clearTimeout(pillTimer.current)
  }, [])
  const closeReactions = (): void => {
    setReacting(null)
    setReactPicker(false)
  }
  const reactingLine = reacting?.kind === 'line' ? (chat.messages.find((l) => l.id === reacting.line.id) ?? reacting.line) : null
  const situational = reacting?.kind === 'situational'
  const pickReaction = (emoji: string): void => {
    if (situational) {
      chat.sendReaction(emoji)
      return
    }
    if (reactingLine != null) toggleReaction(reactingLine, emoji)
    closeReactions()
  }
  const toggleReactions = (): void => {
    inputRef.current?.blur()
    setPicker(false)
    setReactPicker(false)
    setReacting((current) => (current == null ? { kind: 'situational' } : null))
  }
  useEffect(() => {
    if (reacting == null) return
    const onDown = (e: PointerEvent): void => {
      const t = e.target as HTMLElement
      if (reactRef.current?.contains(t) || pickerRef.current?.contains(t) || heartRef.current?.contains(t) || t.closest('[aria-label="React"]')) return
      closeReactions()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reacting])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => closeReactions(), [chat.channel, open, hidden, showMembers])
  // Cancel closes the reactions button's picker, then its bar. The layer is registered once for
  // the bar, so it keeps its place among the layers and popups opened after it. With the focus
  // inside the picker the key is the picker's, which closes itself (below); an engine that saw
  // that press too sends its Cancel here, and it must not take the bar as well.
  useEffect(() => {
    if (!situational) return
    return registerCancelLayer(() => {
      if (reactPickerRef.current) setReactPicker(false)
      else if (performance.now() - pickerCancelledAt.current > PICKER_CANCEL_PRESS_MS) closeReactions()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [situational])
  const insertMention = (name: string): void => {
    setDraft((d) => `${d.replace(/\s*$/, '')} @${name} `.trimStart())
    openIfClosed()
    inputRef.current?.focus()
  }
  useEffect(() => {
    if (!chat.pendingMention) return
    insertMention(chat.pendingMention)
    chat.consumeMention()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.pendingMention])

  const suggestAt = (value: string, caret: number): void => {
    const word = tokenAtCaret(value, caret)
    if (word == null) return setSug(null)
    if (word.kind === 'emoji') {
      const emoji = emojiSuggestionAt(value, caret)
      return setSug(emoji == null ? null : { kind: 'emoji', ...emoji })
    }
    const q = word.query.toLowerCase()
    const nearby = new Set(chat.members.map((m) => m.address.toLowerCase()))
    const people = community == null ? chat.members : [...chat.members, ...communityPeople.filter((m) => !nearby.has(m.address.toLowerCase()))]
    const items = people.filter((m) => memberLabel(m).toLowerCase().includes(q))
    setSug(items.length > 0 ? { kind: 'mention', items, start: word.start, end: caret, sel: 0 } : null)
  }
  const updateDraft = (value: string, caret: number): void => {
    setDraft(value)
    suggestAt(value, caret)
  }

  const replaceRange = (start: number, end: number, text: string): void => {
    const next = [...(draft.slice(0, start) + text + draft.slice(end))].slice(0, MAX_LEN).join('')
    const caret = Math.min(start + text.length, next.length)
    setDraft(next)
    setSug(null)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(caret, caret)
    })
  }
  const accept = (s: Suggestions, i: number): void => {
    chat.playSound('chatEmoji')
    if (s.kind === 'emoji') replaceRange(s.start, s.end, s.items[i].emoji)
    else {
      const m = s.items[i]
      replaceRange(s.start, s.end, `@${mentionName(m.name, m.address, m.claimed)} `)
    }
  }
  const insertAtCaret = (glyph: string): void => {
    const el = inputRef.current
    const start = el?.selectionStart ?? draft.length
    const end = el?.selectionEnd ?? draft.length
    replaceRange(start, end, glyph)
  }

  useEffect(() => {
    if (picker) chat.playSound('chatEmoji')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picker])

  const send = (): void => {
    if (!draft.trim()) return
    chat.send(draft)
    setDraft('')
    setSug(null)
    setPicker(false)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    e.stopPropagation() // keep movement keys out of the engine while typing
    if (e.nativeEvent.isComposing) return
    if (sug && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault()
      setSug(moveSelection(sug, e.key === 'ArrowDown' ? 1 : -1))
    } else if (sug && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault()
      accept(sug, sug.sel)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      send()
    } else if (isCancelKey(e)) {
      setSug(null)
      setPicker(false)
      closeReactions()
      inputRef.current?.blur()
    }
  }

  const emojiRef = useRef<HTMLButtonElement>(null)
  useCloseEmojiPanelOnOutsidePress(picker, pickerRef, emojiRef, () => setPicker(false))

  const focusFromPanel = (e: React.MouseEvent): void => {
    if (!open || (e.target as HTMLElement).closest(`button, a, input, textarea, [role="button"], [role="dialog"], [${MENU_LAYER}]`)) return
    if (window.getSelection()?.toString()) return
    inputRef.current?.focus()
  }

  const toggleEmoji = (): void => {
    openIfClosed()
    closeReactions()
    setPicker((p) => !p)
  }

  if (hidden) return null

  return (
    <ChatMenuOpen.Provider value={setMenuOpen}>
    <div
      ref={setRoot}
      className={`${styles.root} ${open ? styles.open : ''} ${active ? styles.active : ''} ${focused ? styles.focused : ''} ${active && showMembers ? styles.membersOpen : ''} ${hasRail ? styles.withRail : ''}`.trim()}
      onClick={focusFromPanel}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={syncWithin}
      onBlur={(e) => {
        const to = e.relatedTarget as Element | null
        if (to != null && (e.currentTarget.contains(to) || to.closest(`[${MENU_LAYER}]`) != null)) return
        setWithin(false)
      }}
    >
      <div className={styles.main}>
      {open && conversation != null && (
        <DmHeader
          conversation={conversation}
          onClose={() => chat.closeConversation(conversation.address)}
          onDelete={() => {
            chat.deleteHistory(conversation.address)
            clearAutoTranslate(conversation.address)
            clearPingMode(conversation.address)
          }}
          onOpenProfile={openProfile}
        />
      )}
      {open && community != null && (
        <CommunityHeader
          community={community}
          showMembers={showMembers}
          onToggleMembers={() => setShowMembers((s) => !s)}
          onDelete={() => {
            chat.deleteHistory(community.key)
            clearAutoTranslate(community.key)
            clearPingMode(community.key)
          }}
          onClose={() => chat.closeCommunity(community.id)}
        />
      )}
      {open && community != null && <CommunityStreamBanner communityId={community.id} />}
      {open && conversation == null && community == null && (
        <header className={styles.nav}>
          <div className={styles.navLeft}>
            <DclLogo size={28} className={styles.channelIcon} />
            <span className={styles.navTitle}>Nearby</span>
          </div>
          <div className={styles.navRight}>
            <ControlButton
              variant="faint"
              shape="pill"
              className={styles.membersBtn}
              active={showMembers}
              aria-label={`${chat.members.length} nearby`}
              onClick={() => setShowMembers((s) => !s)}
            >
              <MaskIcon src={playersIcon} size={18} />
              {chat.members.length}
            </ControlButton>
            <ConversationMenu
              channel="Nearby"
              entries={[{
                label: 'Delete Chat History',
                danger: true,
                onClick: () => {
                  chat.deleteHistory('Nearby')
                  clearAutoTranslate('Nearby')
                  clearPingMode('Nearby')
                }
              }]}
            />
          </div>
        </header>
      )}

      {open && (
        <div ref={listRef} className={styles.messages} onScroll={() => hoverReaction(null)}>
          {rows.map((r) =>
            r.kind === 'day' ? (
              <DaySeparator key={r.id} ts={r.ts} />
            ) : (
              <Fragment key={r.line.id}>
                {r.line.id === newFrom && <NewSeparator />}
                <ChatBubble
                  line={r.line}
                  arrive={r.line.id >= liveFrom.current}
                  members={chat.members}
                  me={me}
                  onOpenProfile={openProfile}
                  onLocation={teleport}
                  onVisitWorld={hasVisitWorld ? visitWorld : undefined}
                  onOpenUrl={hasOpenUrl ? openUrl : undefined}
                  onReact={openReactionBar}
                  onToggleReaction={toggleReaction}
                  onReactionHover={hoverReaction}
                  onTranslationHover={hoverReaction}
                  reacting={reactingLine?.id === r.line.id}
                  translation={getTranslation(lineKey(r.line), target)}
                  onTranslate={translateLine}
                  onShowOriginal={showLineOriginal}
                />
              </Fragment>
            )
          )}
        </div>
      )}

      {active && picker && (
        <div ref={pickerRef} className={styles.pickerWrap}>
          <EmojiPicker
            onPick={(glyph) => {
              chat.playSound('chatEmoji')
              insertAtCaret(glyph)
            }}
            onClose={() => {
              setPicker(false)
              inputRef.current?.focus()
            }}
          />
        </div>
      )}

      {active && reactPicker && reacting != null && (
        <div ref={pickerRef} className={styles.pickerWrap}>
          <EmojiPicker
            onPick={pickReaction}
            onClose={
              situational
                ? () => {
                    pickerCancelledAt.current = performance.now()
                    setReactPicker(false)
                  }
                : closeReactions
            }
          />
        </div>
      )}

      {active && sug?.kind === 'emoji' && <EmojiSuggestList className={styles.suggestAt} suggestion={sug} onAccept={(i) => accept(sug, i)} />}

      {active && sug?.kind === 'mention' && (
        <div className={`${styles.suggest} ${styles.suggestAt} ${styles.suggestPeople}`}>
          <ul className={styles.suggestList} role="listbox">
            {sug.items.map((m, i) => (
                  <li key={m.address} role="option" aria-selected={i === sug.sel}>
                    <button
                      type="button"
                      className={`${styles.suggestItem} ${i === sug.sel ? styles.suggestActive : ''}`.trim()}
                      onMouseDown={(ev) => ev.preventDefault()}
                      onClick={() => accept(sug, i)}
                    >
                      <Avatar src={m.picture} name={m.name} color={senderColor(m.address, m.name)} size={32} framed className={styles.avatar} />
                      <MemberName member={m} />
                    </button>
                  </li>
                ))}
          </ul>
        </div>
      )}

      <form
        className={styles.inputRow}
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        {open && (
          <button
            type="button"
            className={`${styles.toBottom} ${active && unread > 0 ? styles.toBottomShown : active ? styles.toBottomLeaving : ''}`.trim()}
            aria-label={`${unread} new messages`}
            aria-hidden={!(active && unread > 0)}
            tabIndex={active && unread > 0 ? 0 : -1}
            onClick={scrollToBottom}
          >
            {shownUnread > 9 ? '+9' : shownUnread}
          </button>
        )}
        {blockedState != null ? (
          <BlockedInput state={blockedState} onSettings={onOpenSettings} />
        ) : (
        <textarea
          ref={inputRef}
          rows={1}
          className={styles.input}
          value={draft}
          onChange={(e) => {
            chat.playSound('chatInput')
            updateDraft(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }}
          onSelect={(e) => {
            const el = e.currentTarget
            if (el.selectionStart === el.selectionEnd && sug?.end !== el.selectionStart) suggestAt(el.value, el.selectionStart ?? el.value.length)
          }}
          onFocus={() => {
            setFocused(true)
            openIfClosed()
          }}
          onBlur={() => setFocused(false)}
          placeholder={focused ? 'Write a message' : 'Press Enter to chat'}
          maxLength={MAX_LEN}
          onKeyDown={onKeyDown}
        />
        )}
        {focused && draft.length > 0 && <CharRing len={draft.length} />}
        {!bare && blockedState == null && (
          <EmojiButton ref={emojiRef} className={styles.emojiBtn} open={picker} onToggle={toggleEmoji} />
        )}
      </form>

      {open && active && showMembers && conversation == null && (
        <MembersOverlay
          title={community?.name}
          empty={community != null ? 'No one online' : undefined}
          members={community != null ? communityPeople : chat.members}
          speaking={chat.speaking}
          onOpen={openProfile}
          onBack={() => setShowMembers(false)}
          onClose={() => {
            setShowMembers(false)
            chat.toggle()
          }}
        />
      )}
      </div>
      {hasRail && <ConversationRail chat={chat} onClose={chat.toggle} />}
      <span ref={heartRef} className={styles.heart}>
        {open && (
          <ControlButton
            variant="faint"
            shape="circle"
            className={styles.heartBtn}
            active={situational}
            aria-label="Reactions"
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleReactions}
          >
            <HeartIcon />
          </ControlButton>
        )}
      </span>
      {open && pillTip != null && <PillTip label={pillTip.label} top={pillTip.top} center={pillTip.center} />}
      {open && reactingLine != null && reacting?.kind === 'line' && !reactPicker && (
        <div ref={reactRef} className={styles.reactionLayer}>
          <ReactionBar
            line={reactingLine}
            me={me?.address}
            style={{ top: reacting.top }}
            onPick={pickReaction}
            onMore={() => setReactPicker(true)}
          />
        </div>
      )}
      {open && situational && !reactPicker && (
        <div ref={reactRef} className={styles.reactionLayer} onMouseDown={(e) => e.preventDefault()}>
          <ReactionBar label="Reactions" className={styles.reactionBarAnchored} onPick={pickReaction} onMore={() => setReactPicker(true)}>
            <ScreenReactionsSwitch />
          </ReactionBar>
        </div>
      )}
    </div>
    {
}
    <ReactionLane subscribe={chat.onReaction} anchor={heartRef} />
    </ChatMenuOpen.Provider>
  )
}
