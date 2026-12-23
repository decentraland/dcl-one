// What a memory run reads, all from the engine's own commands and the system.
import type { DclDevClient } from '../driver/dcl-dev.ts'
import type { Explorer } from '../driver/explorer.ts'
import type { Probe, Readings } from './measure.ts'
import { browserMemory } from './process-memory.ts'
import { median } from './stats.ts'

interface PerformanceState {
  fps: number | null
  engineMemoryMiB: number | null
  entityCount: number | null
  sampling: { status: string; pausedReason: string | null }
  snapshot: { takenAtRealSeconds: number } | null
  cpuFrameTimes: { p50Ms: number; p95Ms: number; framesOverHiccupThresholdCount: number } | null
}

/** The engine's live memory and its frames. It summarizes frames in windows of 15 s, so a phase
 *  has frame times once it holds a whole one. It counts them only while its page has the focus, which
 *  the driver gives it even behind another window. */
export function engineProbe(explorer: Explorer): Probe {
  let windows: NonNullable<PerformanceState['cpuFrameTimes']>[] = []
  let last: number | undefined
  let inside = false
  const read = (): Promise<PerformanceState> => explorer.json<PerformanceState>('/performance_state')
  return {
    async begin() {
      windows = []
      inside = false
      last = (await read()).snapshot?.takenAtRealSeconds
    },
    async sample() {
      const state = await read()
      const taken = state.snapshot?.takenAtRealSeconds
      if (taken !== undefined && taken !== last) {
        // the first window that ends in the phase began before it
        if (inside && state.cpuFrameTimes) windows.push(state.cpuFrameTimes)
        inside = true
        last = taken
      }
      return { engineMiB: state.engineMemoryMiB, entities: state.entityCount, fps: state.sampling.status === 'sampling' ? state.fps : null }
    },
    async end() {
      const of = (read: (window: (typeof windows)[number]) => number): number | null => (windows.length > 0 ? median(windows.map(read)) : null)
      return { frameP50Ms: of((w) => w.p50Ms), frameP95Ms: of((w) => w.p95Ms), hiccups: of((w) => w.framesOverHiccupThresholdCount) }
    }
  }
}

/** What the scene and the browser hold as the phase ends, and who else is there. */
export function heldProbe({ explorer, processes }: Pick<DclDevClient, 'explorer' | 'processes'>, note?: (problem: string) => void): Probe {
  return {
    async end() {
      const textures = await explorer.json<{ count: number; bytes: number }>('/texture_cache_state')
      const players = (await explorer.avatarState('all')).filter(({ kind }) => kind === 'otherPlayer').length
      const scenes = (await explorer.liveScenes()).length
      return { textures: textures.count, textureMiB: textures.bytes / 1024 ** 2, scenes, players, ...(await browserMemory(await processes(), note)) }
    }
  }
}

interface Downloads {
  success: number
  cached: number
  failed: number
  bytes: number
  /** The scene files loaded, and those of them that came converted. */
  scene: { files: number; converted: number }
}

/** `/bevy_variants` says `scene: 147 of 947` on a line of its own. */
export function sceneFiles(loadsByKind: string | null): Downloads['scene'] {
  const [, converted, files] = /^scene: (\d+) of (\d+)$/m.exec(loadsByKind ?? '') ?? []
  return { files: Number(files ?? 0), converted: Number(converted ?? 0) }
}

/** The content files the phase asked for: downloaded, or found in the browser's cache. */
export function downloadsProbe(explorer: Explorer): Probe {
  const read = async (): Promise<Downloads> => {
    const { loadsByKind } = await explorer.json<{ loadsByKind: string | null }>('/bevy_variants')
    return { ...(await explorer.json<Omit<Downloads, 'scene'>>('/content_request_state')), scene: sceneFiles(loadsByKind) }
  }
  let before: Downloads
  return {
    async begin() {
      before = await read()
    },
    async end() {
      const now = await read()
      return {
        filesDownloaded: now.success - before.success,
        filesCached: now.cached - before.cached,
        filesFailed: now.failed - before.failed,
        downloadedMiB: (now.bytes - before.bytes) / 1024 ** 2,
        sceneFiles: now.scene.files - before.scene.files,
        sceneFilesConverted: now.scene.converted - before.scene.converted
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

/** `note` is told, perhaps again and again, of what could not be read. */
export function memoryProbes(client: DclDevClient, note?: (problem: string) => void): Probe[] {
  const { explorer } = client
  return [engineProbe(explorer), connectionProbe(explorer), downloadsProbe(explorer), heldProbe(client, note)]
}
