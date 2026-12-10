// The conversation rail beside the chat: the chat's close button, then a list of Nearby, the open
// DM tabs and the open community chats. Each tab carries its unread count; a community's also
// whether one of those lines @-mentions the local user, and whether it is streaming. The list
// scrolls when it holds more than fits, Nearby with it: no scrollbar, its edges fading where more
// tabs wait, and an arrow at each such edge while the pointer is on the rail.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ChatState, CommunityConversation, Conversation } from '../session/useEngineSession'
import { Avatar, ControlButton } from '../../design'
import { useOptionalSession } from '../session/SessionContext'
import { inCommunityStream } from '../voiceChat/callGate'
import { splitName, usePartner } from './chatIdentity'
import arrowLeftIcon from '../../assets/chat/arrow-left.png'
import closeIcon from '../../assets/chat/close-thin.png'
import streamActiveIcon from '../../assets/voice/stream-active.png'
import streamListeningIcon from '../../assets/voice/stream-listening.png'
import styles from './Chat.module.css'
import { DclLogo, MaskIcon, Tooltip } from '@dcl/one-ui'

/** What one press of a scroll arrow moves the list by: about half of the tabs it shows, so the rest stay in view. */
const SCROLL_STEP = 250

/** A tab's name, beside the rail. Drawn on the page's body: inside the list, which scrolls, it would be cut at the rail's edge. */
function RailTip({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <Tooltip surface="dark-bold" label={label} side="left" portal gap={14} closeOnScroll tipClassName={styles.railTip}>
      {children}
    </Tooltip>
  )
}

/** The rail's list and whether it holds tabs past its top and its bottom edge; `tabs` is how many it lists. */
function useScrollEdges(tabs: number): { list: React.RefObject<HTMLDivElement | null>; up: boolean; down: boolean; measure: () => void } {
  const list = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ up: false, down: false })
  const measure = useCallback(() => {
    const el = list.current
    if (el == null) return
    // a pixel of slack: under a fractional --ui-scale the ends do not land on whole pixels
    const up = el.scrollTop > 1
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    setEdges((now) => (now.up === up && now.down === down ? now : { up, down }))
  }, [])
  // a tab added or removed changes what the list holds, not its box
  useLayoutEffect(measure, [measure, tabs])
  // the chat's height follows the voice panel above it
  useEffect(() => {
    const el = list.current
    if (el == null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measure])
  return { list, ...edges, measure }
}

function badge(count: number): React.JSX.Element | null {
  return count > 0 ? <span className={styles.railBadge}>{count > 9 ? '9+' : count}</span> : null
}

/** One DM tab on the rail: face, online dot, unread count; faded while the partner is unavailable. */
function RailTab({ conversation, active, onSelect, onClose }: { conversation: Conversation; active: boolean; onSelect: () => void; onClose: () => void }): React.JSX.Element {
  const { name, picture, color } = usePartner(conversation.address)
  const { base } = splitName(name)
  return (
    <RailTip label={base}>
      <div className={`${styles.railTab} ${active ? styles.railActive : ''} ${conversation.online ? '' : styles.railOff}`.trim()}>
        <button type="button" className={styles.railBtn} aria-label={`Chat with ${base}`} aria-pressed={active} onClick={onSelect}>
          <Avatar src={picture} name={name} color={color} size={32} status={conversation.online ? 'online' : 'offline'} dotPosition="top" />
          {badge(conversation.unread)}
        </button>
        <button type="button" className={styles.railClose} aria-label={`Close chat with ${base}`} onClick={onClose}>
          <MaskIcon src={closeIcon} size={8} />
        </button>
      </div>
    </RailTip>
  )
}

type RailStream = 'live' | 'listening' | null

/** One community chat on the rail: its thumbnail (the initial while it has none), unread count,
 *  mention mark and live-stream mark. */
function CommunityRailTab({ community, active, stream, onSelect, onClose }: { community: CommunityConversation; active: boolean; stream: RailStream; onSelect: () => void; onClose: () => void }): React.JSX.Element {
  // the button's label hides what is inside it: the stream mark is its description instead
  const streamMark = useId()
  return (
    <RailTip label={community.name}>
      <div className={`${styles.railTab} ${active ? styles.railActive : ''}`.trim()}>
        <button type="button" className={styles.railBtn} aria-label={`Chat in ${community.name}`} aria-describedby={stream != null ? streamMark : undefined} aria-pressed={active} onClick={onSelect}>
          <Avatar src={community.thumbnail || undefined} name={community.name} size={32} />
          {community.mention && <span className={styles.railMention} role="img" aria-label="Mentions you" />}
          {stream != null && (
            <img
              id={streamMark}
              className={styles.railLive}
              src={stream === 'listening' ? streamListeningIcon : streamActiveIcon}
              alt={stream === 'listening' ? 'In this voice stream' : 'Live voice stream'}
              width={14}
              height={14}
              draggable={false}
            />
          )}
          {badge(community.unread)}
        </button>
        <button type="button" className={styles.railClose} aria-label={`Close chat in ${community.name}`} onClick={onClose}>
          <MaskIcon src={closeIcon} size={8} />
        </button>
      </div>
    </RailTip>
  )
}

export function ConversationRail({ chat, onClose }: { chat: ChatState; onClose: () => void }): React.JSX.Element {
  const voiceChat = useOptionalSession()?.voiceChat
  const stream = (id: string): RailStream => {
    if (voiceChat == null) return null
    if (inCommunityStream(voiceChat.state, id)) return 'listening'
    return voiceChat.active.some((c) => c.communityId === id) ? 'live' : null
  }
  const { list, up, down, measure } = useScrollEdges(chat.conversations.length + chat.communities.length)
  const scroll = (by: number): void => list.current?.scrollBy({ top: by, behavior: 'smooth' })
  return (
    <nav className={styles.rail} aria-label="Conversations">
      <div className={styles.railHead}>
        <ControlButton variant="dark" aria-label="Close chat" onClick={onClose} data-ui-sound="soft">
          <MaskIcon src={closeIcon} size={10} />
        </ControlButton>
      </div>
      <div className={styles.railScroll} data-more-up={up || undefined} data-more-down={down || undefined}>
        <div ref={list} className={styles.railList} onScroll={measure}>
          <RailTip label="Nearby">
            <button
              type="button"
              className={`${styles.railBtn} ${styles.railNearby} ${chat.channel === 'Nearby' ? styles.railActive : ''}`.trim()}
              aria-label="Nearby chat"
              aria-pressed={chat.channel === 'Nearby'}
              onClick={() => chat.select('Nearby')}
            >
              <DclLogo size={32} />
              {badge(chat.nearbyUnread)}
            </button>
          </RailTip>
          {chat.conversations.map((c) => (
            <RailTab key={c.address} conversation={c} active={chat.channel === c.address} onSelect={() => chat.select(c.address)} onClose={() => chat.closeConversation(c.address)} />
          ))}
          {chat.communities.map((c) => (
            <CommunityRailTab key={c.id} community={c} active={chat.channel === c.key} stream={stream(c.id)} onSelect={() => chat.select(c.key)} onClose={() => chat.closeCommunity(c.id)} />
          ))}
        </div>
        {/* For the pointer: the keyboard reaches every tab by Tab, and the focused tab scrolls into view. */}
        {up && (
          <span className={`${styles.railScrollBtn} ${styles.railScrollUp}`}>
            <ControlButton variant="solid" shape="circle" tabIndex={-1} aria-label="Scroll conversations up" onClick={() => scroll(-SCROLL_STEP)}>
              <MaskIcon src={arrowLeftIcon} size={12} />
            </ControlButton>
          </span>
        )}
        {down && (
          <span className={`${styles.railScrollBtn} ${styles.railScrollDown}`}>
            <ControlButton variant="solid" shape="circle" tabIndex={-1} aria-label="Scroll conversations down" onClick={() => scroll(SCROLL_STEP)}>
              <MaskIcon src={arrowLeftIcon} size={12} />
            </ControlButton>
          </span>
        )}
      </div>
    </nav>
  )
}
