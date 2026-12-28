// Notifications: the notifications list, persisting "mark as read", and a poll for new ones.
//   from: notifications service via BevyApi.kernelFetch (signed GET list / PUT read).
//   The service has no push channel, so this scene polls every POLL_INTERVAL_S for new
//   notifications and pushes the ones it has not sent yet as `notificationsNew`. The poll reads from
//   a look-back before the newest timestamp it has seen: a notification carries its event's time,
//   and one about a transaction (a gift, a sale) is stored minutes after the block it names.
import { getPlayer } from '@dcl/sdk/players'
import { serviceBase, signed } from '../http'
import { identity } from '../identity'
import type { Ctx } from '../bridge'
import type { AppNotification } from '@explorer-core/engine/protocol'
import { notificationTimeMs } from '@explorer-core/lib/notificationTime'

/** How often each open Explorer asks, so a toast may come this much later than its notification. The panel
 *  reads the list as it opens, and friends and calls have streams of their own. */
export const POLL_INTERVAL_S = 30
/** A failing service is retried with doubling waits up to this cap. */
export const POLL_BACKOFF_MAX_S = 60
/** How far before the newest timestamp seen the poll reads. A sale carries its block's
 *  timestamp even when publication and the notification job store it much later. */
export const POLL_LOOKBACK_MS = 15 * 60_000
/** Use a scheduled poll to check the panel's page for older events that arrived late. */
const PAGE_REFRESH_S = 60
const PAGE_SIZE = 50
const PANEL_QUERY = `limit=${PAGE_SIZE}&from=0`

type NotificationRaw = {
  id: string
  type: string
  timestamp: string
  read: boolean
  metadata?: Record<string, unknown>
}

async function base(): Promise<string> {
  return `${await serviceBase('notifications')}/notifications`
}

function toApp(n: NotificationRaw): AppNotification {
  return { id: n.id, type: n.type, timestamp: n.timestamp, read: n.read, metadata: n.metadata ?? {} }
}

async function fetchList(query: string): Promise<AppNotification[]> {
  const res = await signed<{ notifications?: NotificationRaw[] }>(`${await base()}?${query}`)
  return (res?.notifications ?? []).map(toApp)
}

export function registerNotifications(ctx: Ctx): void {
  // The cursor is the newest timestamp the server has sent us, never the local clock, and `from`
  // on a short poll is the cursor less POLL_LOOKBACK_MS. Polling
  // starts once the page has fetched the list (world entry), so the first poll never re-announces
  // what the panel already holds. If that fetch fails, polling starts anyway with no cursor.
  let armed = false
  let cursor: number | undefined
  // Whether the page holds this account's list. Until it does, a poll's unread ones may be from
  // before the session: the first such poll is sent as a backlog and is the baseline from then on.
  let listed = false
  // The ids already sent to the page: the look-back returns them again on every poll.
  let seen = new Set<string>()
  let inFlight = false
  let waitS = POLL_INTERVAL_S
  let elapsedS = 0
  let sincePageS = 0
  // History just outside a full initial page can surface when a broadcast expires.
  // The service orders ties by descending id, so remember both parts of the boundary.
  let oldest: { time: number; id: string } | undefined
  // Bumped on every account switch or disarm: an answer to a request sent under an older
  // generation belongs to the previous account and is dropped.
  let generation = 0

  // The first poll comes at a random point of the interval, so clients that entered together don't ask together.
  const arm = (): void => {
    if (!armed) elapsedS = Math.random() * POLL_INTERVAL_S
    armed = true
  }

  const advance = (list: AppNotification[]): void => {
    if (!listed && list.length === PAGE_SIZE) {
      const last = list[PAGE_SIZE - 1]
      const time = notificationTimeMs(last.timestamp)
      if (time != null) oldest = { time, id: last.id }
    }
    for (const n of list) {
      const t = notificationTimeMs(n.timestamp)
      if (t != null && (cursor == null || t > cursor)) cursor = t
    }
  }

  // Automatic and manual page reads can both expose older history when a broadcast expires.
  const newOnPage = (n: AppNotification): boolean => {
    if (n.read || seen.has(n.id)) return false
    if (oldest == null) return true
    const time = notificationTimeMs(n.timestamp)
    return time != null && (time > oldest.time || (time === oldest.time && n.id > oldest.id))
  }

  const disarm = (): void => {
    generation++
    armed = false
    cursor = undefined
    oldest = undefined
    listed = false
    seen = new Set()
    waitS = POLL_INTERVAL_S
    elapsedS = 0
    sincePageS = 0
  }

  identity.onChange(disarm)

  ctx.on('getNotifications', async () => {
    const gen = generation
    let notifications: AppNotification[]
    try {
      notifications = await fetchList(PANEL_QUERY)
    } catch (e) {
      // Poll anyway, from no cursor: the backed-off poll keeps retrying, so a failed fetch at
      // world entry doesn't leave toasts off for the session.
      if (gen === generation) arm()
      throw e
    }
    if (gen !== generation) return
    sincePageS = 0
    advance(notifications)
    // One the panel reads before the next poll is new all the same: its toast and its popup are due.
    const fresh = listed ? notifications.filter(newOnPage) : []
    for (const n of notifications) seen.add(n.id)
    listed = true
    arm()
    if (fresh.length > 0) ctx.send({ kind: 'notificationsNew', notifications: fresh })
    ctx.send({ kind: 'notifications', notifications })
  })

  ctx.on('markNotificationsRead', (msg) => {
    if (msg.ids.length === 0) return
    void (async () => {
      await signed(`${await base()}/read`, 'PUT', { notificationIds: msg.ids })
    })().catch((e: unknown) => {
      console.error('[notifications] markRead failed', e)
    })
  })

  const poll = async (gen: number): Promise<void> => {
    // Include read rows on the wider pass so old unread history beyond the panel's
    // latest 50 cannot become a new toast. Keep the pass due until a request succeeds.
    const refresh = cursor != null && sincePageS >= PAGE_REFRESH_S
    const query = refresh ? PANEL_QUERY : `onlyUnread=true&limit=${PAGE_SIZE}${cursor != null ? `&from=${Math.max(cursor - POLL_LOOKBACK_MS, 1)}` : ''}`
    const unread = (await fetchList(query)).filter((n) => !n.read)
    // An account switch while the request was out: its answer belongs to the old account.
    if (gen !== generation || !armed) return
    if (refresh) sincePageS = 0
    advance(unread)
    const fresh = refresh ? unread.filter(newOnPage) : unread.filter((n) => !seen.has(n.id))
    for (const n of fresh) seen.add(n.id)
    const backlog = !listed
    listed = true
    if (fresh.length > 0) ctx.send({ kind: 'notificationsNew', notifications: fresh, ...(backlog ? { backlog: true } : {}) })
  }

  ctx.push((dt) => {
    const player = getPlayer()
    if (player == null) {
      // Logged out (the engine clears the player). A guest is read like anyone, as in
      // unity-explorer: a guest account has notifications, a throwaway guest just gets none.
      if (armed) disarm()
      return
    }
    if (!armed || inFlight) return
    elapsedS += dt
    sincePageS += dt
    if (elapsedS < waitS) return
    elapsedS = 0
    inFlight = true
    const gen = generation
    poll(gen)
      .then(() => {
        if (gen === generation) waitS = POLL_INTERVAL_S
      })
      .catch((e: unknown) => {
        if (gen === generation) waitS = Math.min(waitS * 2, POLL_BACKOFF_MAX_S)
        console.error('[notifications] poll failed', e)
      })
      .finally(() => {
        inFlight = false
      })
  })
}
