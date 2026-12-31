// Friends: list, requests, blocked, and friend actions.
//   from: BevyApi.social.* (the engine's authenticated social-service client).
// No store: we poll the social API directly (~every 1s) and push on change, so the whole
// friends surface is right here in one file.
import { getPlayer } from '@dcl/sdk/players'
import { BevyApi, type FriendStatusData, type FriendRequestData } from '../bevy-api'
import { relay } from '../system-helpers'
import { identity } from '../identity'
import { serviceBase, signed } from '../http'
import type { Ctx } from '../bridge'
import type { BlockedUser, Friend, FriendRequest } from '@explorer-core/engine/protocol'
import type { BlockedUserData } from '@explorer-core/engine/generated'

const toFriend = (f: FriendStatusData): Friend => ({
  address: f.address,
  name: f.name,
  picture: f.profilePictureUrl !== '' ? f.profilePictureUrl : undefined,
  // the engine only emits "online" | "offline" | "away" (generated type widens to string)
  status: f.status as Friend['status'],
  claimed: f.hasClaimedName,
  nameColor: f.nameColor ?? undefined
})
const toRequest = (r: FriendRequestData): FriendRequest => ({
  address: r.address,
  name: r.name,
  picture: r.profilePictureUrl !== '' ? r.profilePictureUrl : undefined,
  message: r.message ?? undefined,
  id: r.id,
  createdAt: r.createdAt,
  claimed: r.hasClaimedName,
  nameColor: r.nameColor ?? undefined
})
const toBlocked = (b: BlockedUserData): BlockedUser => ({
  address: b.address,
  name: b.name,
  picture: b.profilePictureUrl !== '' ? b.profilePictureUrl : undefined,
  claimed: b.hasClaimedName,
  nameColor: b.nameColor ?? undefined
})

async function friendCount(address: string): Promise<number | undefined> {
  const url = `${await serviceBase('socialApi')}/v1/users/${encodeURIComponent(address)}/friend-count`
  const total = (await signed<{ total?: unknown }>(url))?.total
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : undefined
}

// While the block lists cannot be read, the wait before each next try doubles from the first to the second.
const BLOCKS_RETRY_S = 1
const BLOCKS_RETRY_MAX_S = 30

export function registerFriends(ctx: Ctx): void {
  const social = BevyApi.social

  // Actions React triggers (accept/reject/cancel/delete/block/unblock).
  ctx.on('friendAction', (msg) => {
    const a = msg.address
    const run: Promise<unknown> =
      msg.op === 'request' ? social.sendFriendRequest(a, msg.message)
        : msg.op === 'accept' ? social.acceptFriendRequest(a)
          : msg.op === 'reject' ? social.rejectFriendRequest(a)
            : msg.op === 'cancel' ? social.cancelFriendRequest(a)
              : msg.op === 'delete' ? social.deleteFriend(a)
                : msg.op === 'block' ? social.blockUser(a)
                  : social.unblockUser(a)
    run.then(
      () => {
        ctx.send({ kind: 'friendActionDone', op: msg.op, address: a })
        if (msg.op === 'block' || msg.op === 'unblock') blocksChanged()
        acc = 1 // refresh on the next frame instead of waiting for the poll
      },
      (e: unknown) => {
        console.error('[friends] action failed', e)
        ctx.send({ kind: 'friendActionFailed', op: msg.op, address: a, error: String(e) })
      }
    )
  })

  ctx.on('getMutualFriends', async (msg) => {
    const list = await social.getMutualFriends(msg.address).catch(() => [])
    ctx.send({
      kind: 'mutualFriends',
      address: msg.address,
      friends: list.map((f) => ({ address: f.address, name: f.name, picture: f.profilePictureUrl !== '' ? f.profilePictureUrl : undefined }))
    })
  })

  // A player's friend count, for the passport. The social service's own route, signed as the
  // player. A service without the route, a failed request or an answer that is not a count sends
  // nothing, and the passport shows no count.
  ctx.on('getFriendCount', async (msg) => {
    const total = await friendCount(msg.address).catch(() => undefined)
    if (total != null) ctx.send({ kind: 'friendCount', address: msg.address, total })
  })

  // Poll the social service ~every 1s; push only when something changed. The service's event
  // streams trigger an immediate refresh; the poll stays as the fallback.
  let acc = 1
  let elapsed = 0
  let availableSince: number | null = null
  const refresh = (): void => {
    acc = 1
  }
  relay('friendship', async () => await social.getFriendshipEventStream(), refresh)
  relay('friendConnectivity', async () => await social.getFriendConnectivityStream(), refresh)
  relay('blockUpdates', async () => await social.getBlockUpdateStream(), () => {
    blocksChanged()
    refresh()
  })
  let busy = false
  let lastKey = ''
  let blockedStale = true
  let blocked: string[] = []
  let blockedUsers: BlockedUserData[] = []
  // Who has blocked the local user. The block update stream fires for both directions, so it's
  // refreshed alongside the blocked list, and retried on its own when only this call fails.
  let blockedBy: string[] = []
  let blockedByStale = true
  let blocksRetryWait = 0
  let blocksRetryAt = 0
  let blocksChanges = 0
  // Read both on the next poll, even while a retry waits or a read is out.
  const blocksChanged = (): void => {
    blocksChanges++
    blockedStale = true
    blockedByStale = true
    blocksRetryAt = 0
  }
  let session = 0
  identity.onSessionEnd(() => {
    session++
    // The next session polls at once: a read of this one may never answer.
    busy = false
    acc = 1
    blocked = []
    blockedUsers = []
    blockedBy = []
    blocksRetryWait = 0
    pushUnavailable(true)
  })
  ctx.push((dt) => {
    elapsed += dt
    acc += dt
    if (acc < 1 || busy) return
    // What a poll reads is dropped once its session has ended.
    const isCurrent = identity.session(() => getPlayer()?.userId ?? null)
    const started = session
    acc = 0
    busy = true
    void poll(isCurrent).finally(() => {
      if (started === session) busy = false
    })
  })

  // Presence restarts with the connection: everyone reads offline until connectivity events
  // arrive, so forget the old statuses and restart the grace period when it comes back.
  function pushUnavailable(sessionEnded = false): void {
    lastStatus.clear()
    availableSince = null
    blocksChanged()
    const me = getPlayer()
    push(false, [], [], [], [], [], [], me != null && !me.isGuest, sessionEnded)
  }

  async function poll(isCurrent: () => boolean): Promise<void> {
    try {
      const initialized = await social.getSocialInitialized()
      if (!isCurrent()) return
      if (!initialized) {
        pushUnavailable()
        return
      }
      const [online, received, sent] = await Promise.all([
        social.getOnlineFriends(),
        social.getReceivedFriendRequests(),
        social.getSentFriendRequests()
      ])
      if (!isCurrent()) return
      const readBlocks = elapsed >= blocksRetryAt
      const seenChanges = blocksChanges
      let blocksFailed = false
      // The blocked list is a network call to the social service (the rest is the engine's
      // in-memory copy), so it's fetched only when it can have changed, not on every poll.
      if (readBlocks && blockedStale) {
        blockedStale = false
        try {
          const users = await social.getBlockedUsers()
          if (!isCurrent()) return
          blockedUsers = users
          blocked = users.map((b) => b.address)
        } catch {
          if (!isCurrent()) return
          blockedStale = blocksFailed = true
        }
      }
      // Best effort: without it the passport just can't tell that this user blocked you.
      if (readBlocks && blockedByStale) {
        blockedByStale = false
        try {
          const status = await social.getBlockingStatus?.()
          if (!isCurrent()) return
          blockedBy = (status?.blockedByUsers ?? []).map((a) => a.toLowerCase())
        } catch (e) {
          if (!isCurrent()) return
          console.error('[friends] blocking status failed', e)
          blockedByStale = blocksFailed = true
        }
      }
      if (blocksFailed) {
        blocksRetryWait = Math.min(Math.max(blocksRetryWait * 2, BLOCKS_RETRY_S), BLOCKS_RETRY_MAX_S)
        if (blocksChanges === seenChanges) blocksRetryAt = elapsed + blocksRetryWait
      } else if (readBlocks) blocksRetryWait = 0
      push(true, online, received, sent, blocked, blockedUsers, blockedBy, false)
    } catch (e) {
      console.error('[friends] poll failed', e)
    }
  }

  const lastStatus = new Map<string, string>()
  function push(
    available: boolean,
    online: FriendStatusData[],
    received: FriendRequestData[],
    sent: FriendRequestData[],
    blocked: string[],
    blockedUsers: BlockedUserData[],
    blockedBy: string[],
    loading: boolean,
    sessionEnded = false
  ): void {
    const friends = online.map(toFriend)
    // "X is online" only for real transitions, not for everyone already online when the service starts.
    if (available) availableSince ??= elapsed
    const settled = availableSince != null && elapsed - availableSince > 5
    for (const f of friends) {
      const was = lastStatus.get(f.address)
      if (settled && was === 'offline' && f.status === 'online') ctx.send({ kind: 'friendOnline', address: f.address })
      lastStatus.set(f.address, f.status)
    }
    const recv = received.map(toRequest)
    const snt = sent.map(toRequest)
    const key = `${String(available)}|${String(loading)}|${blockedUsers.map((b) => b.address + b.name + b.profilePictureUrl).join(',')}|${friends.map((f) => `${f.address}${f.status}${f.picture ?? ''}`).join(',')}|${recv.map((r) => r.id).join(',')}|${snt.map((r) => r.id).join(',')}|${blocked.join(',')}|${blockedBy.join(',')}`
    if (key === lastKey && !sessionEnded) return
    lastKey = key
    ctx.send({ kind: 'friends', available, loading, friends, received: recv, sent: snt, blocked, blockedUsers: blockedUsers.map(toBlocked), blockedBy, ...(sessionEnded && { sessionEnded }) })
  }
}
