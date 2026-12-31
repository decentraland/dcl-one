// An engine without a browser, for what drives a client.
import { ClientGoneError, FakeConsole } from '../driver/console.ts'
import { Explorer } from '../driver/explorer.ts'
import { PageMessages, type ScenarioClient } from '../driver/run-scenario.ts'

export const HOME = { url: 'https://dcl.dev', name: 'dcl-one-poc' }
export const PLAZA = { name: 'plaza', position: [0, -1] as const, title: /genesis plaza/i }

/** An engine that travels at once, with a scene wherever the player lands. */
export class FakeEngine {
  realmName = HOME.name
  position = [8, 0, 1600]
  arrivals = 0
  inWorld = false
  gone = false
  rooms = ['scene', 'realm']
  readonly messages = new PageMessages()
  /** By command name: a test can change one at any time. */
  readonly replies: ConstructorParameters<typeof FakeConsole>[0] & {}
  readonly console: FakeConsole
  readonly client: ScenarioClient

  constructor() {
    const arrive = (): string => {
      this.arrivals += 1
      this.inWorld = true
      return '{}'
    }
    const jumpIn = JSON.stringify({ found: true, name: 'Jump In', role: 'button', actionable: true, input: 'trusted' })
    this.replies = {
      world_state: () => {
        return JSON.stringify({ inWorld: this.inWorld, arrivals: this.arrivals, realm: HOME.url, realmName: this.realmName, position: this.position })
      },
      hud_wait: jumpIn,
      hud_click: () => (arrive(), jumpIn),
      changerealm: (line) => {
        const [, world] = /\/world\/(.+)$/.exec(line) ?? []
        this.realmName = world ?? HOME.name
        this.position = [8, 0, 8]
        return arrive()
      },
      teleport: (line) => {
        const [, x, y] = line.split(' ').map(Number)
        this.position = [x! * 16 + 8, 0, y! * 16 + 8]
        arrive()
        return JSON.stringify({ arrived: true })
      },
      scene_loading_state: () => JSON.stringify({ outOfWorld: false, isReady: true, state: 'running', sceneHash: 'bafyscene', firstRing: { arrival: this.arrivals, sinceReadyMs: 0 } }),
      live_scenes: 'Genesis Plaza [bafyscene]',
      connectivity_state: () => JSON.stringify({ connectionLost: false, rooms: this.rooms.map((scope) => ({ scope, state: 'connected' })) }),
      pulse_state: JSON.stringify({ state: 'connected', authenticated: true })
    }
    this.console = new FakeConsole(this.replies)
    const { run } = this.console
    this.console.run = async (line) => {
      if (this.gone) throw new ClientGoneError(line, 'the page crashed')
      return run.call(this.console, line)
    }
    this.client = {
      explorer: new Explorer(this.console),
      home: HOME,
      worldUrl: (name) => `https://dcl.dev/worlds-content-server/world/${name}`,
      messages: this.messages,
      close: async () => {
        await this.console.close()
        // nothing answers any more, so what still waits ends with the run
        this.gone = true
      }
    }
  }

  say(text: string, kind = 'error'): void {
    this.messages.push({ at: Date.now(), target: 'iframe', kind, text })
  }
}
