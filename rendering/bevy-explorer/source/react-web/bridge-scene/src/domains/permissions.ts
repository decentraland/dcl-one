// Permissions: relays a scene's permission prompts (e.g. ChangeRealm) to the React HUD and
// sends the user's decision back; relays each permission a scene uses (allowed or refused) so the
// HUD can list them, and which of them act on the player now, and rewrites a stored rule when the
// player revisits one from that list. The
// engine only runs this RPC path when native UI permissions are off (the react-web build) —
// otherwise it draws its own Bevy dialog.
//   from: SystemApi.getPermissionRequestStream / getPermissionUsedStream / setSinglePermission /
//   setPermanentPermission / getPermanentPermissions / consoleCommand('reset_permissions').
import { getRealm } from '~system/Runtime'
import { BevyApi, type PermissionUsedRaw } from '../bevy-api'
import { relay } from '../system-helpers'
import type { Ctx } from '../bridge'
import type { PermissionUsedMessage } from '@explorer-core/engine/protocol'

// A scene exercising a permission every frame (Fetch, MovePlayer) reports a use every frame; the
// HUD keeps one entry per scene + type, so repeated allows within this window are not sent. Every
// refusal is: the HUD skips the one the player clicked and counts the rest.
const USED_REPEAT_MS = 2000

export function registerPermissions(ctx: Ctx): void {
  // realm + scene hash → what liveSceneInfo says of it, filled on first sight so a busy scene costs
  // one lookup. By realm, as a world's own scene can be another realm's portable.
  const known = new Map<string, { sceneName: string; isPortable: boolean }>()
  const sceneFacts = async (hash: string, realm: string): Promise<{ sceneName: string; isPortable: boolean }> => {
    const key = `${realm}|${hash}`
    const held = known.get(key)
    if (held != null) return held
    try {
      const info = (await BevyApi.liveSceneInfo()).find((s) => s.hash === hash)
      if (info != null) {
        const facts = { sceneName: info.title, isPortable: info.isPortable }
        known.set(key, facts)
        return facts
      }
    } catch (e) {
      console.error('[permissions] liveSceneInfo failed', e)
    }
    return { sceneName: 'A scene', isPortable: false }
  }

  relay('permissions', async () => await BevyApi.getPermissionRequestStream(), async (req) => {
    if (req.type === 'cancelled') {
      // resolved engine-side (an "Always …" answer to an earlier prompt covers it): drop the prompt
      ctx.send({ kind: 'permissionWithdrawn', id: req.id })
      return
    }
    // The engine's request names the scene by its HASH alone. Resolve the title (hash→title) and the
    // current realm from the existing SystemApi. Both are best-effort: a failure must never drop the
    // request (else no dialog ever shows).
    let sceneName = 'A scene'
    let realm = ''
    try {
      sceneName = (await BevyApi.liveSceneInfo()).find((s) => s.hash === req.scene)?.title ?? 'A scene'
    } catch (e) {
      console.error('[permissions] liveSceneInfo failed', e)
    }
    try {
      realm = await BevyApi.getRealmProvider()
    } catch (e) {
      console.error('[permissions] getRealmProvider failed', e)
    }
    ctx.send({
      kind: 'permissionRequest',
      id: req.id,
      ty: req.ty,
      sceneName,
      scene: req.scene,
      realm,
      isPortable: req.isPortable,
      additional: req.additional ?? undefined
    })
  })

  // The realm a rule is stored under: the engine writes every scene's RealmInfo (the bridge's
  // included) from the realm it is connected to, as the about url without its `/about`. The
  // engine matches that as a prefix of the about url it keys realm rules by.
  const realmProvider = async (): Promise<string> => {
    try {
      return (await getRealm({})).realmInfo?.baseUrl ?? ''
    } catch (e) {
      console.error('[permissions] getRealm failed', e)
      return ''
    }
  }

  const lastSent = new Map<string, number>()
  // what acts on the player now, by scene + type: sent again to a page that starts late
  const inForce = new Map<string, PermissionUsedMessage>()
  ctx.on('hello', () => {
    for (const msg of inForce.values()) ctx.send(msg)
  })
  const openUsed = async (): Promise<AsyncIterable<PermissionUsedRaw>> => {
    // A stream opened again may have missed an end. The engine sends what is in force to a
    // stream that attaches, so everything held is ended and the engine's list restores it. Only
    // once the stream is open: while opening fails, what is held still shows.
    const stream = await BevyApi.getPermissionUsedStream()
    for (const msg of inForce.values()) ctx.send({ ...msg, inForce: false })
    inForce.clear()
    return stream
  }
  relay('permissionsUsed', openUsed, async (use) => {
    if (use.inForce != null) {
      // a start or an end, not a use: each one counts, so the repeat window does not apply
      const key = `${use.scene}|${use.ty}`
      const realm = await realmProvider()
      const msg: PermissionUsedMessage = {
        kind: 'permissionUsed',
        ty: use.ty,
        ...(await sceneFacts(use.scene, realm)),
        scene: use.scene,
        realm,
        allowed: true,
        inForce: use.inForce
      }
      if (use.inForce) inForce.set(key, msg)
      else inForce.delete(key)
      ctx.send(msg)
      return
    }
    if (use.wasAllowed) {
      const key = `${use.scene}|${use.ty}`
      const now = Date.now()
      const last = lastSent.get(key)
      if (last != null && now - last < USED_REPEAT_MS) return
      lastSent.set(key, now)
    }
    const realm = await realmProvider()
    ctx.send({
      kind: 'permissionUsed',
      ty: use.ty,
      ...(await sceneFacts(use.scene, realm)),
      scene: use.scene,
      realm,
      allowed: use.wasAllowed
    })
  })

  // The review dialog only rewrites stored rules — there is no request to resolve. 'visit'
  // forgets the type at every level (the page answers from then on), so an accidental "Always deny
  // for Global" is one click to undo. Below Global sits only the built-in default, Allow for some
  // types, so a cleared Global rule is stored as Ask: the scene asks, rather than silently acting.
  // A portable's rule carries no realm: the realm's rules are the ordinary scenes' alone.
  ctx.on('getPermissionRules', async (msg) => {
    const realm = await realmProvider()
    const at = async (level: 'Scene' | 'Realm' | 'Global', value?: string): Promise<Array<{ ty: string; allow: 'Allow' | 'Deny' | 'Ask' }>> =>
      (await BevyApi.getPermanentPermissions({ level, value }).catch((e) => {
        console.error('[permissions] getPermanentPermissions failed', e)
        return []
      })).map((item) => ({ ty: item.ty, allow: item.allow }))
    // From the live scenes, not getPortablesStream, which leaves startup portables out. The
    // super-user scenes run on rights of their own, which are not the player's answers.
    const live = await BevyApi.liveSceneInfo().catch((e) => {
      console.error('[permissions] liveSceneInfo failed', e)
      return []
    })
    const [scene, realmRules, global, portables] = await Promise.all([
      msg.scene == null ? [] : at('Scene', msg.scene),
      at('Realm', realm),
      at('Global'),
      Promise.all(
        live
          .filter((s) => s.isPortable && !s.isSuper)
          .map(async (s) => ({ scene: s.hash, sceneName: s.title, rules: await at('Scene', s.hash) }))
      )
    ])
    ctx.send({ kind: 'permissionRules', scene: msg.scene, realm, rules: { scene, realm: realmRules, global }, portables })
  })

  ctx.on('resetPermissions', async () => {
    if (BevyApi.consoleCommand == null) return
    await BevyApi.consoleCommand('reset_permissions', [])
  })

  ctx.on('permissionRule', (msg) => {
    if (msg.level === 'visit') {
      BevyApi.setPermanentPermission({ level: 'Scene', value: msg.scene, ty: msg.ty, allow: null })
      if (msg.realm != null) BevyApi.setPermanentPermission({ level: 'Realm', value: msg.realm, ty: msg.ty, allow: null })
      BevyApi.setPermanentPermission({ level: 'Global', ty: msg.ty, allow: 'Ask' })
      return
    }
    const level = msg.level === 'scene' ? 'Scene' : msg.level === 'realm' ? 'Realm' : 'Global'
    const value = msg.level === 'scene' ? msg.scene : msg.level === 'realm' ? msg.realm : undefined
    const cleared = level === 'Global' ? 'Ask' : null
    BevyApi.setPermanentPermission({ level, value, ty: msg.ty, allow: msg.allow == null ? cleared : msg.allow ? 'Allow' : 'Deny' })
  })

  // 'once' and 'visit' resolve just this request (the page keeps the visit memory); the
  // "Always for …" levels persist a permanent rule,
  // which the engine immediately applies to the outstanding request (no separate resolve): a
  // portable's prompt offers no Realm level, as that rule would not apply to it.
  ctx.on('permissionResolve', (msg) => {
    if (msg.level === 'once' || msg.level === 'visit') {
      BevyApi.setSinglePermission({ id: msg.id, allow: msg.allow })
      return
    }
    const level = msg.level === 'scene' ? 'Scene' : msg.level === 'realm' ? 'Realm' : 'Global'
    const value = msg.level === 'scene' ? msg.scene : msg.level === 'realm' ? msg.realm : undefined
    BevyApi.setPermanentPermission({ level, value, ty: msg.ty, allow: msg.allow ? 'Allow' : 'Deny' })
  })
}
