
import { type GotoTarget, isGenesisParcel, isWorldName, isWorldParcel, parseGotoTarget, worldName, worldOfRealm } from '../lobby/goto'

export type ChatCommand =
  | { kind: 'send'; text: string }
  | { kind: 'goto'; target: GotoTarget; local: boolean }
  | { kind: 'reload' }
  | { kind: 'commands' }
  | { kind: 'debug'; target: string }
  | { kind: 'console'; command: string; hasArgs: boolean; line: string }
  | { kind: 'system'; message: string }

const GOTO_USAGE =
  '/goto <x,y | x,y/spawn | random | crowd | world | world/x,y | world/spawn | world/x,y/spawn>\n  Teleport inside of Genesis or World\n  x,y is in the realm you are in; random and crowd are in Genesis City; genesis or main is the city, any other name is a world'
const GOTO_LOCAL_USAGE = '/goto-local <x,y | x,y/spawn | spawn>\n  Teleport inside of the current realm'
const WORLD_USAGE = '/world <world>\n  Jump to a world (alias of /goto world)'
const usageReply = (usage: string): string => `🔴 Invalid parameters, usage:\n${usage}`
const invalid = (usage: string): ChatCommand => ({ kind: 'system', message: usageReply(usage) })

export const HELP_TEXT = [
  'Available commands:',
  '/help — show this help',
  GOTO_USAGE,
  GOTO_LOCAL_USAGE,
  WORLD_USAGE,
  '/reload — reload the current scene',
  '/commands — list the engine console commands',
  '/debug [section | help] — open the debug panel, find a section, or list its sections',
  '/<command> [args] — run any engine console command (see /commands; /help <command> for its usage)',
].join('\n')

/** Engine console commands chat never runs nor lists: other HUDs' and harnesses' tooling, and spawn/kill (`/spawn <url> true` starts a scene with super-user rights). */
export const HUD_HIDDEN_COMMANDS: ReadonlySet<string> = new Set([
  'set_scene',
  'scene_stats',
  'scene_target',
  'scene_logs',
  'scene_entities',
  'entity_components',
  'inspect_component',
  'scene_tree',
  'crdt_snapshot',
  'crdt_initial',
  'component_names',
  'component_default',
  'component_schema',
  'screenshot',
  'set_component',
  'set_component_raw',
  'new_entity',
  'save_composite',
  'delete_component',
  'delete_entity',
  'freeze_scene',
  'unfreeze_scene',
  'tick_scene',
  'highlight',
  'scene_content',
  'asset_catalog',
  'init_asset',
  'lock_preview',
  'unlock_preview',
  'show_ui',
  'login_guest',
  'login_previous',
  'login_identity',
  'logout',
  'chat',
  'spawn',
  'kill',
  'clear',
  'exit',
])

function consoleLine(name: string, rest: string): ChatCommand {
  return { kind: 'console', command: name, hasArgs: rest !== '', line: rest === '' ? `/${name}` : `/${name} ${rest}` }
}

/** Render an engine console reply as a chat system line. `args` is only asked whether it is empty. */
export function formatConsoleReply(command: string, args: readonly unknown[], output: string): string {
  if (command === 'help' && args.length === 0) {
    return output
      .split('\n')
      .filter((line) => {
        const m = line.match(/^\s*\/(\S+)/)
        return m == null || !HUD_HIDDEN_COMMANDS.has(m[1])
      })
      .join('\n')
      .trim()
  }
  const unknown = output.match(/^Command not recognized: `[^`]*`/)
  if (unknown != null) return `${unknown[0]}. Type /commands for the list.`
  return output.trim() || `(no output for /${command})`
}

function destination(rest: string): string | null {
  const arg = rest.replace(/,\s+/g, ',')
  return arg === '' || /\s/.test(arg) ? null : arg
}

function parseGoto(rest: string): ChatCommand {
  const arg = destination(rest)
  return arg == null ? invalid(GOTO_USAGE) : { kind: 'goto', target: parseGotoTarget(arg), local: false }
}

function parseGotoLocal(rest: string): ChatCommand {
  const arg = destination(rest)
  if (arg == null) return invalid(GOTO_LOCAL_USAGE)
  const target = parseGotoTarget(arg)
  if (target.random || target.crowd) return invalid(GOTO_LOCAL_USAGE)
  if (target.world == null) return { kind: 'goto', target, local: true }
  if (target.parcel != null || target.spawnPoint != null || /[,/]/.test(target.world)) return invalid(GOTO_LOCAL_USAGE)
  return { kind: 'goto', target: { ...target, world: null, spawnPoint: target.world }, local: true }
}

function parseWorld(rest: string): ChatCommand {
  const arg = destination(rest)
  if (arg == null || arg.includes(',') || arg.includes('/')) return invalid(WORLD_USAGE)
  return { kind: 'goto', target: { world: arg, parcel: null, spawnPoint: null, random: false, crowd: false }, local: false }
}

export interface GotoHere {
  kind: 'genesis' | 'world' | 'other'
  realm: string | null
  parcel: { x: number; y: number }
  heading: string | null
}

export type GotoPlan =
  | { kind: 'reply'; message: string }
  | { kind: 'teleport'; x: number; y: number; spawnPoint?: string; reply: string }
  | { kind: 'travel'; realm: string; parcel?: { x: number; y: number }; spawnPoint?: string; reply: string; world?: string }

const outside = (p: { x: number; y: number }): GotoPlan => ({ kind: 'reply', message: `🔴 Error: Parcel (${p.x}, ${p.y}) is outside of the bounds.` })
const teleported = (p: { x: number; y: number }): string => `🟢 You teleported to ${p.x},${p.y}.`
const REALM_URL = /^https?:\/\//i
const GENESIS_NAMES: ReadonlySet<string> = new Set(['genesis', 'main'])
const GENESIS_PLAZA = { x: 0, y: 0 }

export function resolveGoto(target: GotoTarget, local: boolean, here: GotoHere, genesisRealm: string): GotoPlan {
  const spawnPoint = target.spawnPoint ?? undefined
  const inGenesis = (p: { x: number; y: number }): boolean => isGenesisParcel(p.x, p.y)
  const inWorld = (p: { x: number; y: number }): boolean => isWorldParcel(p.x, p.y)
  if (target.world == null) {
    const parcel = target.parcel ?? here.parcel
    const genesisPlace = target.random || target.crowd
    const toGenesis = !local && genesisPlace && here.kind !== 'genesis'
    const inside = here.kind === 'genesis' || toGenesis ? inGenesis(parcel) : here.kind === 'other' || inWorld(parcel)
    if (target.parcel != null && !inside) return outside(parcel)
    if (toGenesis) return { kind: 'travel', realm: genesisRealm, parcel, spawnPoint, reply: teleported(parcel) }
    if (here.heading != null) return { kind: 'travel', realm: here.heading, parcel, spawnPoint, reply: teleported(parcel) }
    return { kind: 'teleport', ...parcel, spawnPoint, reply: teleported(parcel) }
  }

  const name = target.world
  const toGenesis = GENESIS_NAMES.has(name.toLowerCase())
  const url = REALM_URL.test(name)
  if (!toGenesis && !url && !isWorldName(name)) return { kind: 'reply', message: usageReply(GOTO_USAGE) }
  if (target.parcel != null && !(toGenesis ? inGenesis(target.parcel) : inWorld(target.parcel))) return outside(target.parcel)
  const realm = toGenesis ? genesisRealm : url ? name : worldName(name)
  const there = toGenesis ? here.kind === 'genesis' : here.kind === 'world' && here.realm === worldOfRealm(realm)
  if (there) {
    if (target.parcel == null && spawnPoint == null) return { kind: 'reply', message: `🟡 You are already in ${name}!` }
    if (here.heading == null) {
      const parcel = target.parcel ?? here.parcel
      return { kind: 'teleport', ...parcel, spawnPoint, reply: teleported(parcel) }
    }
  }
  const world = toGenesis || url ? undefined : name
  const reply = world != null ? `🟢 Welcome to the ${world} world!` : `🟢 Welcome to ${toGenesis ? 'Genesis City' : name}!`
  return { kind: 'travel', realm, parcel: target.parcel ?? (toGenesis ? GENESIS_PLAZA : undefined), spawnPoint, reply, world }
}

export function parseChatCommand(input: string): ChatCommand {
  const text = input.trim()
  if (!text.startsWith('/')) return { kind: 'send', text }

  const [word, ...restParts] = text.split(/\s+/)
  const rest = text.slice(word.length).trim()
  const name = word.slice(1).toLowerCase()
  switch (name) {
    case 'help':
      if (restParts.length > 0) return consoleLine('help', `/${restParts[0].replace(/^\//, '')}`)
      return { kind: 'system', message: HELP_TEXT }
    case 'debug': return { kind: 'debug', target: rest.trim() }
    case 'commands':
      return { kind: 'commands' }
    case 'reload':
      // Bare `/reload` targets the player's scene (the engine's bare `/reload` reloads every scene, this HUD's bridge included); with a hash it is the engine command.
      if (restParts.length > 0) return consoleLine('reload', rest)
      return { kind: 'reload' }
    case 'goto':
      return parseGoto(rest)
    case 'goto-local':
      return parseGotoLocal(rest)
    case 'world':
      return parseWorld(rest)
    default:
      if (name === '' || HUD_HIDDEN_COMMANDS.has(name)) {
        return { kind: 'system', message: `Unknown command ${word}. Type /help for the list.` }
      }
      return consoleLine(name, rest)
  }
}
