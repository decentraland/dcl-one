
import type { NearbyMember } from '@explorer-core/engine/protocol'
import { buildNameIndex, parseMessage, resolveMention } from '@explorer-core/features/chat/chatParse'

export function MessageText({
  text,
  members,
  styles,
  onMention,
  onLocation,
  onWorld,
  onUrl
}: {
  text: string
  members: NearbyMember[]
  styles: { url: string; mention: string; location: string; world: string; bold: string; italic: string }
  onMention: (address: string, name: string, e: React.MouseEvent) => void
  onLocation: (x: number, y: number) => void
  onWorld?: (name: string) => void
  onUrl?: (url: string) => void
}): React.JSX.Element {
  const index = buildNameIndex(members)
  let bold = false
  let italic = false
  const styled = (className?: string): string | undefined =>
    [className, bold ? styles.bold : null, italic ? styles.italic : null].filter(Boolean).join(' ') || undefined
  return (
    <>
      {parseMessage(text).map((t, i) => {
        if (t.type === 'tag') {
          if (t.style === 'b') bold = !t.close
          else italic = !t.close
          return null
        }
        if (t.type === 'url') {
          if (!onUrl) {
            return (
              <a key={i} className={styled(styles.url)} href={t.value} target="_blank" rel="noreferrer noopener">
                {t.value}
              </a>
            )
          }
          // Keeps a long URL flowing inline. Every way to open it is taken over, so it opens only through onUrl.
          return (
            <a
              key={i}
              className={styled(styles.url)}
              href={t.value}
              target="_blank"
              rel="noreferrer noopener"
              draggable={false}
              onClick={(e) => {
                e.preventDefault()
                onUrl(t.value)
              }}
              onAuxClick={(e) => {
                e.preventDefault()
                if (e.button === 1) onUrl(t.value)
              }}
              onContextMenu={(e) => e.preventDefault()}
              onDragStart={(e) => e.preventDefault()}
            >
              {t.value}
            </a>
          )
        }
        if (t.type === 'world') {
          if (!onWorld) return <span key={i} className={styled()}>{t.value}</span>
          return (
            <button key={i} type="button" className={styled(styles.world)} onClick={() => onWorld(t.value)}>
              {t.value}
            </button>
          )
        }
        if (t.type === 'location') {
          return (
            <button key={i} type="button" className={styled(styles.location)} onClick={() => onLocation(t.x, t.y)}>
              {t.value}
            </button>
          )
        }
        if (t.type === 'mention') {
          const addr = resolveMention(t, index)
          if (!addr) return <span key={i} className={styled()}>{t.value}</span>
          return (
            <button
              key={i}
              type="button"
              className={styled(styles.mention)}
              onClick={(e) => onMention(addr, t.name, e)}
              onContextMenu={(e) => onMention(addr, t.name, e)}
            >
              @{t.name}
            </button>
          )
        }
        return <span key={i} className={styled()}>{t.value}</span>
      })}
    </>
  )
}
