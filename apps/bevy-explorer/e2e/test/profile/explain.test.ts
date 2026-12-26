// Who a slow frame's time is charged to, on traces made of a few stacks.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { type Cause, explain, type Explained, type ExplainedPhase, NoNamesError, phaseMarks } from '../../profile/explain.ts'
import { explainedLines } from '../../profile/summary.ts'
import type { RunRecord } from '../../profile/record.ts'
import type { Thread, Timeline, Trace } from '../../profile/trace.ts'

const MS = 1000
const IDLE = ['(idle)']
const UPDATE = '<bevy_app[0123456789abcdef]::app::App>::update'
const RENDER = '<bevy_render::pipelined_rendering::PipelinedRenderingPlugin as bevy_app::plugin::Plugin>::cleanup::{closure#0}'
const POOL = '__bevy_compute_worker_main'
const PARK = '<parking::Inner>::park'
/** A system as Bevy runs it: only the wrapper's type names it. */
const system = (name: string): string => `<bevy_ecs::system::schedule_system::InfallibleSystemWrapper<bevy_ecs::system::function_system::FunctionSystem<fn(bevy_ecs::system::Query<(&A, &B)>) -> (), ${name}>> as System>::run_unsafe`

/** A thread that runs each stack from its moment on, in ms. */
function thread(id: number, stacks: [atMs: number, stack: string[]][], more: Partial<Thread> & { url?: string } = {}): Thread {
  const { url = 'webgpu_build_bg.wasm', ...rest } = more
  const nodes: Thread['nodes'] = new Map([[0, { name: '(root)', url: '', parent: undefined }]])
  const node = stacks.map(([, stack]) =>
    stack.reduce((parent, name) => {
      nodes.set(nodes.size, { name, url, parent })
      return nodes.size - 1
    }, 0)
  )
  return { id: `1:${id}`, name: 'DedicatedWorker thread', nodes, at: stacks.map(([at]) => at * MS), node, compiling: { at: [], what: [] }, ...rest }
}

const timeline = (...events: [atMs: number, what: string | undefined][]): Timeline => ({ at: events.map(([at]) => at * MS), what: events.map(([, what]) => what) })

interface Client {
  engine: Thread
  renderer: Thread
  others?: Thread[]
  gpu?: Timeline
  /** In ms. */
  frames?: number[]
  marks?: [string, number][]
}

/** A run with one phase, from 0 to 330 ms, and one frame that takes from 100 to 300. */
function run({ engine, renderer, others = [], gpu = timeline(), frames = [50, 100, 300, 310], marks }: Client): Trace {
  const { from, to } = phaseMarks(0)
  return {
    marks: new Map((marks ?? [[from, 0], [to, 330]]).map(([name, at]) => [name, at * MS])),
    frames: new Map([[renderer.id, frames.map((at) => at * MS)]]),
    threads: [engine, renderer, ...others],
    gpu
  }
}

/** The causes as `place: what`, in whole percent. */
const shares = ({ causes }: ExplainedPhase): Record<string, number> => Object.fromEntries(causes.map(({ place, what, waiting, share }) => [`${place}: ${what}${waiting ? ' (waiting)' : ''}`, Math.round(share * 100)]))

describe('when a slow frame is explained', () => {
  let engine: Thread
  let renderer: Thread
  let phase: ExplainedPhase

  beforeEach(() => {
    engine = thread(1, [[0, [UPDATE]], [90, IDLE], [2000, IDLE]])
    renderer = thread(2, [[0, [RENDER]], [90, IDLE], [2000, IDLE]])
  })

  describe("and a system on the engine's thread was working", () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, system('scene_runner::update_ui'), 'text::layout', 'text::shape']], [180, [UPDATE, system('scene_runner::update_ui'), 'text::layout', 'font::load']], [290, IDLE], [2000, IDLE]])
      phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
    })

    it('should name the system, from the type of its wrapper', () => {
      assert.deepEqual(shares(phase), { 'engine: scene_runner::update_ui': 95, 'nobody: nothing was working': 5 })
    })

    it('should count the frame only for a cause with a tenth of it or more', () => {
      assert.deepEqual(phase.causes.map(({ frames }) => frames), [1, 0])
    })

    it('should follow it down while one function holds most of its time', () => {
      assert.deepEqual(phase.causes[0]!.inside, ['text::layout', 'font::load'])
    })

    it('should count only the slow frame, and say when it was', () => {
      const { frames, slow, slowMs, worst } = phase
      assert.deepEqual({ frames, slow, slowMs, at: worst[0]!.atMs, ms: worst[0]!.ms }, { frames: 3, slow: 1, slowMs: 200, at: 100, ms: 200 })
    })
  })

  describe('and the renderer worked for longer than the engine', () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, 'a::quick']], [150, [UPDATE, 'bevy_render::pipelined_rendering::renderer_extract', PARK]], [2000, IDLE]])
      renderer = thread(2, [[0, [RENDER]], [100, [RENDER, 'wgpu::compile']], [280, IDLE], [2000, IDLE]])
      phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
    })

    it('should charge the renderer, not the engine that waited for it', () => {
      assert.deepEqual(shares(phase), { 'renderer: wgpu::compile': 90, 'nobody: nothing was working': 10 })
    })
  })

  describe('and the engine only seemed to be busy for longer', () => {
    beforeEach(() => {
      renderer = thread(2, [[0, [RENDER]], [100, [RENDER, 'wgpu::compile']], [180, IDLE], [2000, IDLE]])
    })

    describe('and it waited for tasks that nobody was at', () => {
      beforeEach(() => {
        engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, system('world::spread'), PARK]], [300, IDLE], [2000, IDLE]])
        phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
      })

      it('should charge the renderer while it worked, and say who waited after', () => {
        assert.deepEqual(shares(phase), { 'renderer: wgpu::compile': 40, 'engine: world::spread (waiting)': 60 })
      })
    })

    describe('and it was inside the browser, which may be a wait', () => {
      beforeEach(() => {
        engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, '(program)']], [300, IDLE], [2000, IDLE]])
        phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
      })

      it('should charge the renderer while it worked', () => {
        assert.deepEqual(shares(phase), { 'renderer: wgpu::compile': 40, 'engine: inside the browser': 60 })
      })
    })
  })

  describe('and one system runs for two types', () => {
    const prepare = (type: string): string => system(`bevy_render::prepare_assets<${type}>`)

    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, prepare('bevy_render::mesh::RenderMesh')]], [160, [UPDATE, prepare('bevy_render::texture::GpuImage')]], [300, IDLE], [2000, IDLE]])
      phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
    })

    it('should keep them apart', () => {
      assert.deepEqual(shares(phase), { 'engine: bevy_render::prepare_assets<GpuImage>': 70, 'engine: bevy_render::prepare_assets<RenderMesh>': 30 })
    })
  })

  describe('and the recording ends in a freeze', () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE, 'a::work']], [330, IDLE]])
      renderer = thread(2, [[0, [RENDER]], [330, IDLE]])
      phase = explain(run({ engine, renderer, frames: [10, 20] }), [{ name: 'a' }]).phases[0]!
    })

    it('should count the frame that never came', () => {
      assert.deepEqual([phase.slow, phase.longestMs, shares(phase)], [1, 310, { 'engine: a::work': 100 }])
    })
  })

  describe('and the engine waited for a task', () => {
    const parked = (id: number): Thread => thread(id, [[0, [POOL, PARK]], [2000, IDLE]])

    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, system('world::spread'), PARK]], [300, IDLE], [2000, IDLE]])
    })

    describe('and threads of the pool were working', () => {
      beforeEach(() => {
        const others = [thread(3, [[0, [POOL, 'a::task']], [2000, IDLE]]), thread(4, [[0, [POOL, 'b::task']], [2000, IDLE]]), parked(5)]
        phase = explain(run({ engine, renderer, others }), [{ name: 'a' }]).phases[0]!
      })

      it('should charge them in equal parts', () => {
        assert.deepEqual(shares(phase), { 'task pool: a::task': 50, 'task pool: b::task': 50 })
      })
    })

    describe('and only a worker of another kind was working', () => {
      beforeEach(() => {
        phase = explain(run({ engine, renderer, others: [parked(3), thread(4, [[0, ['other::worker']], [2000, IDLE]])] }), [{ name: 'a' }]).phases[0]!
      })

      it('should say what waited', () => {
        assert.deepEqual(shares(phase), { 'engine: world::spread (waiting)': 100 })
      })
    })
  })

  describe('and the engine waited for a scene', () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, [UPDATE, 'scene_runner::run_scene_loop', '<dcl_wasm::scene_replies::SceneReplies>::wait', '<std::sys::sync::condvar::futex::Condvar>::wait_timeout']], [300, IDLE], [2000, IDLE]])
      const pool = thread(3, [[0, [POOL, 'a::task']], [2000, IDLE]])
      const scene = thread(4, [[0, IDLE], [100, ['step', 'onUpdate']], [2000, IDLE]], { url: 'http://127.0.0.1/engine/pkg/sandbox_worker.bundle.js' })
      phase = explain(run({ engine, renderer, others: [pool, scene] }), [{ name: 'a' }]).phases[0]!
    })

    it('should charge the scene, not a pool that worked for others', () => {
      assert.deepEqual(shares(phase), { "scene: a scene's own code": 100 })
      assert.deepEqual(phase.causes[0]!.inside, ['onUpdate'])
    })
  })

  describe('and neither of the two was working', () => {
    const page = (stack: string[]): Thread => thread(9, [[0, stack], [2000, IDLE]], { name: 'CrRendererMain' })
    let gpu: Timeline

    beforeEach(() => {
      gpu = timeline([100, 'Queue::Submit'], [150, 'IOSurfaceImageBacking::WaitForCommandsToBeScheduled::Dawn'], [250, undefined])
    })

    describe("and the page's own thread was", () => {
      beforeEach(() => {
        phase = explain(run({ engine, renderer, gpu, others: [page(['(garbage collector)'])] }), [{ name: 'a' }]).phases[0]!
      })

      it('should charge that thread', () => {
        assert.deepEqual(shares(phase), { 'page: JavaScript garbage collection': 100 })
      })
    })

    describe('and only the page of another process was', () => {
      beforeEach(() => {
        const other = { ...page(['(garbage collector)']), id: '2:9' }
        phase = explain(run({ engine, renderer, others: [other, page(IDLE)] }), [{ name: 'a' }]).phases[0]!
      })

      it('should not charge it', () => {
        assert.deepEqual(shares(phase), { 'nobody: nothing was working': 100 })
      })
    })

    describe('and only the GPU process was', () => {
      beforeEach(() => {
        phase = explain(run({ engine, renderer, gpu, others: [page(IDLE)] }), [{ name: 'a' }]).phases[0]!
      })

      it('should tell its work from its wait for the GPU', () => {
        assert.deepEqual(shares(phase), { 'GPU process: the GPU itself': 50, 'GPU process: Queue::Submit': 25, 'nobody: nothing was working': 25 })
      })
    })
  })

  describe('and the browser compiled on the thread', () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE]], [100, ['(program)']], [200, ['(program)']], [300, IDLE], [2000, IDLE]], { compiling: timeline([200, 'wasm.OnFinishedUnits'], [300, undefined]) })
      phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
    })

    it('should tell it from the rest of the browser', () => {
      assert.deepEqual(shares(phase), { 'engine: inside the browser': 50, 'engine: WebAssembly compilation': 50 })
    })
  })

  describe("and only Bevy's own functions were on the stack", () => {
    beforeEach(() => {
      engine = thread(1, [[0, [UPDATE, 'std::thread::local::LocalKey::with']], [300, IDLE], [2000, IDLE]])
      const pool = thread(3, [[0, [POOL, PARK]], [200, [POOL, 'a::task']], [2000, IDLE]])
      phase = explain(run({ engine, renderer, others: [pool] }), [{ name: 'a' }]).phases[0]!
    })

    it('should charge the thread of the pool while it was working', () => {
      assert.deepEqual(shares(phase), { "engine: Bevy's own machinery": 50, 'task pool: a::task': 50 })
    })
  })

  describe('and a part of it has no samples', () => {
    beforeEach(() => {
      engine = thread(1, [[250, [UPDATE, 'a::work']], [2000, IDLE]])
      renderer = thread(2, [[250, [RENDER]], [251, IDLE], [2000, IDLE]])
      phase = explain(run({ engine, renderer }), [{ name: 'a' }]).phases[0]!
    })

    it('should say so, so that the shares are of the whole frame', () => {
      assert.deepEqual(shares(phase), { 'nobody: not recorded': 75, 'engine: a::work': 25 })
    })
  })
})

describe('when the phases of a run are explained', () => {
  const [first, second] = [phaseMarks(0), phaseMarks(1)]
  let client: Client

  beforeEach(() => {
    client = { engine: thread(1, [[0, [UPDATE, 'a::work']], [5000, IDLE]]), renderer: thread(2, [[0, [RENDER]], [1, IDLE], [5000, IDLE]]) }
  })

  describe('and frames lie across the edges of the phases', () => {
    beforeEach(() => {
      client.marks = [[first.from, 0], [first.to, 200], [second.from, 250], [second.to, 700]]
      client.frames = [10, 110, 400, 500, 800]
    })

    it('should give each phase the part that is in it, and tell how long the frame was', () => {
      const { phases } = explain(run(client), [{ name: 'a' }, { name: 'b' }])
      assert.deepEqual(phases.map(({ name, slow, slowMs }) => [name, slow, slowMs]), [['a', 2, 190], ['b', 3, 450]])
      assert.deepEqual(phases.map(({ worst }) => worst.map(({ atMs, ms }) => [atMs, ms])), [[[110, 290], [10, 100]], [[250, 300], [0, 290], [150, 100]]])
    })

    describe('and one barely reaches into the next', () => {
      beforeEach(() => {
        client.frames = [10, 110, 190, 270, 280]
      })

      it('should leave it out of the phase that has too little of it', () => {
        assert.deepEqual(explain(run(client), [{ name: 'a' }, { name: 'b' }]).phases.map(({ name, slow }) => [name, slow]), [['a', 2], ['b', 1]])
      })
    })
  })

  describe('and one has no end', () => {
    beforeEach(() => {
      client.marks = [[first.from, 0]]
      client.frames = [100, 200, 4000]
    })

    it('should explain one that failed up to the end of the recording', () => {
      const { phases, missing } = explain(run(client), [{ name: 'a', error: 'it failed' }])
      assert.deepEqual([phases[0]!.slow, missing], [3, []])
    })

    it('should say that the end of one that did not fail is missing', () => {
      const { phases, missing } = explain(run(client), [{ name: 'a' }])
      assert.deepEqual([phases[0]!.slow, missing], [3, ['the end of "a"']])
    })
  })

  describe('and one failed before another', () => {
    beforeEach(() => {
      client.marks = [[first.from, 0], [second.from, 300], [second.to, 5000]]
      client.frames = [100, 200, 4000]
    })

    it('should end it where the next one begins', () => {
      assert.deepEqual(explain(run(client), [{ name: 'a', error: 'it failed' }, { name: 'b' }]).phases.map(({ name, slow }) => [name, slow]), [['a', 2], ['b', 2]])
    })
  })

  describe('and the last one took no time', () => {
    beforeEach(() => {
      client.marks = [[first.from, 0], [first.to, 5000], [second.from, 5001], [second.to, 5001]]
    })

    it('should not take it for one that was not recorded', () => {
      const { phases, missing } = explain(run(client), [{ name: 'a' }, { name: 'b' }])
      assert.deepEqual([phases[1]!.frames, missing], [0, []])
    })
  })

  describe('and the recording ended before they did', () => {
    beforeEach(() => {
      client.marks = [[first.from, 0]]
    })

    it('should say what it does not hold', () => {
      const { phases, missing } = explain(run(client), [{ name: 'a' }, { name: 'b' }])
      assert.deepEqual([phases.length, missing], [1, ['the end of "a"', 'all of "b"']])
    })
  })

  describe('and the recording ended before all of them', () => {
    beforeEach(() => {
      client.marks = []
    })

    it('should fail rather than explain nothing', () => {
      assert.throws(() => explain(run(client), [{ name: 'a' }]), /the trace has room for none of its phases/)
    })
  })

  describe('and the functions have no names', () => {
    beforeEach(() => {
      client.engine = thread(1, [[0, ['wasm-function[1]', 'wasm-function[2]']], [5000, IDLE]])
      client.renderer = thread(2, [[0, ['wasm-function[3]']], [5000, IDLE]])
    })

    it('should refuse the build', () => {
      assert.throws(() => explain(run(client), [{ name: 'a' }]), (error) => error instanceof NoNamesError && /needs a build with function names/.test(error.message))
    })

    describe('and others do, not the ones that tell the threads apart', () => {
      beforeEach(() => {
        client.engine = thread(1, [[0, ['bevy_app::another::name', 'a::work']], [5000, IDLE]])
      })

      it('should not blame the build', () => {
        assert.throws(() => explain(run(client), [{ name: 'a' }]), /has to learn the engine's new names/)
      })
    })
  })
})

describe('when what filled the slow frames is written', () => {
  let explained: Explained
  let record: Pick<RunRecord, 'client'>

  beforeEach(() => {
    const cause = { place: 'engine', what: 'a::b::run', inside: ['a::one', 'a::two', 'a::Three::four'], waiting: false, share: 0.7, frames: 2 } satisfies Cause as Cause
    explained = {
      phases: [
        { name: 'at plaza', frames: 1000, longestMs: 200, slow: 2, slowMs: 300, causes: [cause, { ...cause, what: 'a::wait', inside: [], waiting: true, share: 0.29, frames: 1 }, { ...cause, what: 'a::small', share: 0.01, frames: 0 }], worst: [{ atMs: 1500, ms: 200, causes: [{ place: 'engine', what: 'a::b::run', waiting: false, share: 0.6 }, { place: 'engine', what: 'a::wait', waiting: true, share: 0.4 }] }] },
        { name: 'at home', frames: 500, longestMs: 48.4, slow: 0, slowMs: 0, causes: [], worst: [] }
      ],
      missing: []
    }
    record = { client: { optimized: true } } as unknown as Pick<RunRecord, 'client'>
  })

  it('should give each cause a row, add up the small ones, and tell the slowest frame', () => {
    assert.deepEqual(explainedLines(explained, record).slice(0, 9), [
      'at plaza: 2 of 1,000 frames took over 50 ms, 0.3 s together',
      '    share  frames  where   what',
      '    70 %        2  engine  a: run > … > a: two > a: Three::four',
      '    29 %        1  engine  a: wait (waiting)',
      '    1 %                    1 smaller ones',
      '  The slowest:',
      '    200 ms, 1.5 s in: 60 % a: run, 40 % a: wait (waiting)',
      '',
      'at home: none of 500 frames took over 50 ms; the longest took 48'
    ])
  })

  it('should say what so few slow frames, or none, do not show', () => {
    const text = explainedLines(explained, record).join('\n')
    assert.match(text, /a stall that comes only the first time needs a client that has not done it yet/)
    assert.match(text, /Fewer than 3 slow frames may not come again/)
  })

  it('should say neither when there were enough', () => {
    assert.doesNotMatch(explainedLines({ phases: [{ ...explained.phases[0]!, slow: 3 }], missing: [] }, record).join('\n'), /first time|come again/)
  })

  it('should say that the build is not the one players get, and what was not recorded', () => {
    const text = explainedLines({ ...explained, missing: ['all of "b"'] }, { client: { optimized: false } } as unknown as RunRecord).join('\n')
    assert.match(text, /this one is not: what is small/)
    assert.match(text, /NOT RECORDED: all of "b"/)
  })
})
