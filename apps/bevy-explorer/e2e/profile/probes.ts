// What a memory run reads, all from the engine's own commands and the system.
import type { DclDevClient } from '../driver/dcl-dev.ts'
import type { Explorer } from '../driver/explorer.ts'
import type { Probe, Readings } from './measure.ts'
import { browserMemory } from './process-memory.ts'
import { median } from './stats.ts'

/** Told, perhaps again and again, of what could not be read. */
type Note = (problem: string) => void

/** The number a command's reply has at `path`, or null when it has none to give. A number that the
 *  engine calls something else by now is noted: as nothing, or 0, it would look like a good result. */
function numberAt(command: string, reply: unknown, path: string, note?: Note): number | null {
  let value = reply
  for (const name of path.split('.')) if (value !== null) value = (value as Record<string, unknown> | undefined)?.[name]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value !== null) note?.(`${command} has no ${path}, so this tool and this engine do not match`)
  return null
}

const FRAMES = ['p50Ms', 'p95Ms', 'maxMs', 'framesOverHiccupThresholdCount', 'hiccupThresholdMs'] as const

/** The engine's live memory and its frames. It summarizes frames in windows of 15 s, so a phase
 *  has frame times once it holds a whole one. It counts them only while its page has the focus, which
 *  the driver gives it even behind another window. */
export function engineProbe(explorer: Explorer, note?: Note): Probe {
  let windows: Record<(typeof FRAMES)[number] | 'seconds', number | null>[] = []
  let last: number | null = null
  let inside = false
  const read = async (): Promise<{ samples: boolean; at: (path: string) => number | null }> => {
    const state = await explorer.json<{ sampling?: { status?: string } }>('/performance_state')
    return { samples: state.sampling?.status === 'sampling', at: (path) => numberAt('/performance_state', state, path, note) }
  }
  return {
    async begin() {
      windows = []
      inside = false
      const { at } = await read()
      last = at('snapshot.takenAtRealSeconds')
      // also a phase too short for a window tells of what the engine calls something else
      for (const name of FRAMES) at(`cpuFrameTimes.${name}`)
    },
    async sample() {
      const { samples, at } = await read()
      const taken = at('snapshot.takenAtRealSeconds')
      if (taken !== null && taken !== last) {
        // the first window that ends in the phase began before it
        if (inside) windows.push({ ...(Object.fromEntries(FRAMES.map((name) => [name, at(`cpuFrameTimes.${name}`)])) as Record<(typeof FRAMES)[number], number | null>), seconds: at('snapshot.durationSeconds') })
        inside = true
        last = taken
      }
      return { engineMiB: at('engineMemoryMiB'), entities: at('entityCount'), fps: samples ? at('fps') : null }
    },
    async end() {
      const of = (name: keyof (typeof windows)[number], join: (values: number[]) => number): number | null => {
        const values = windows.map((window) => window[name]).filter((value) => value !== null)
        return values.length > 0 ? join(values) : null
      }
      const sum = (values: number[]): number => values.reduce((all, one) => all + one, 0)
      return {
        frameP50Ms: of('p50Ms', median),
        frameP95Ms: of('p95Ms', median),
        frameMaxMs: of('maxMs', (values) => Math.max(...values)),
        hiccups: of('framesOverHiccupThresholdCount', sum),
        hiccupMs: of('hiccupThresholdMs', median),
        frameSeconds: of('seconds', sum)
      }
    }
  }
}

/** What the scene and the browser hold as the phase ends, and who else is there. */
export function heldProbe({ explorer, processes }: Pick<DclDevClient, 'explorer' | 'processes'>, note?: Note): Probe {
  return {
    async end() {
      const textures = await explorer.json<unknown>('/texture_cache_state')
      const bytes = numberAt('/texture_cache_state', textures, 'bytes', note)
      const players = (await explorer.avatarState('all')).filter(({ kind }) => kind === 'otherPlayer').length
      const scenes = (await explorer.liveScenes()).length
      return { textures: numberAt('/texture_cache_state', textures, 'count', note), textureMiB: bytes === null ? null : bytes / 1024 ** 2, scenes, players, ...(await browserMemory(await processes(), note)) }
    }
  }
}

const REQUESTS = ['success', 'cached', 'failed', 'bytes'] as const

/** The scene files loaded, and those of them that came converted: `/bevy_variants` says
 *  `scene: 147 of 947` on a line of its own, and nothing before any file came. */
export function sceneFiles(loadsByKind: unknown, note?: Note): { files: number | null; converted: number | null } {
  if (loadsByKind !== null && (typeof loadsByKind !== 'string' || !/^.+: \d+ of \d+$/m.test(loadsByKind))) {
    note?.('/bevy_variants does not say how many files came converted, so this tool and this engine do not match')
    return { files: null, converted: null }
  }
  const [, converted, files] = /^scene: (\d+) of (\d+)$/m.exec(loadsByKind ?? '') ?? []
  return { files: Number(files ?? 0), converted: Number(converted ?? 0) }
}

/** The content files the phase asked for: downloaded, or found in the browser's cache. */
export function downloadsProbe(explorer: Explorer, note?: Note): Probe {
  const read = async (): Promise<Record<(typeof REQUESTS)[number] | 'files' | 'converted', number | null>> => {
    const { loadsByKind } = await explorer.json<{ loadsByKind: unknown }>('/bevy_variants')
    const requests = await explorer.json<unknown>('/content_request_state')
    const counts = Object.fromEntries(REQUESTS.map((name) => [name, numberAt('/content_request_state', requests, name, note)])) as Record<(typeof REQUESTS)[number], number | null>
    return { ...counts, ...sceneFiles(loadsByKind, note) }
  }
  let before: Awaited<ReturnType<typeof read>>
  return {
    async begin() {
      before = await read()
    },
    async end() {
      const now = await read()
      const since = (name: keyof typeof before, unit = 1): number | null => (now[name] === null || before[name] === null ? null : (now[name] - before[name]) / unit)
      return {
        filesDownloaded: since('success'),
        filesCached: since('cached'),
        filesFailed: since('failed'),
        downloadedMiB: since('bytes', 1024 ** 2),
        sceneFiles: since('files'),
        sceneFilesConverted: since('converted')
      }
    }
  }
}

/** How often a room or the server was found disconnected. */
export function connectionProbe(explorer: Explorer): Probe {
  let lost = 0
  return {
    async begin() {
      lost = 0
    },
    async sample(): Promise<Readings> {
      const { connectionLost, rooms } = await explorer.connectivity()
      if (connectionLost || rooms.some(({ state }) => ['reconnecting', 'disconnected', 'failed'].includes(state))) lost += 1
      return {}
    },
    async end() {
      return { disconnectedReads: lost }
    }
  }
}

export function memoryProbes(client: Pick<DclDevClient, 'explorer' | 'processes'>, note?: Note): Probe[] {
  const { explorer } = client
  return [engineProbe(explorer, note), connectionProbe(explorer), downloadsProbe(explorer, note), heldProbe(client, note)]
}
