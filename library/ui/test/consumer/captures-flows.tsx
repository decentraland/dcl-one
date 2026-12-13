// Flows for captures/capture.ts's test: `walk` and `focus` keep the runner's rules, each other one breaks one of them.
import { useLayoutEffect, useState, type FocusEvent, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { CaptureFlowInfo } from '../../captures/flow'

const DOCS = 'https://docs.example.com/guide?token=kept-out'

/** Gates a step releases, each opened once. */
const gates = new Map<string, () => void>()
const gate = (name: string) => new Promise<void>((resolve) => gates.set(name, resolve))
const handoffs: string[] = []
const effects: Record<string, unknown> = {}
/** What reading the effects does besides, on a page that sets it. */
let onEffects: (() => void) | undefined
// With `?loud`, the page logs an error as it loads, before any flow is drawn.
if (new URLSearchParams(location.search).has('loud')) console.error('Loading broke something')

function Walk() {
  const [name, setName] = useState('')
  const [answered, setAnswered] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<'idle' | 'waiting' | 'done'>('idle')
  const [escaped, setEscaped] = useState(false)
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setEscaped(true)
      effects.escaped = true
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  return (
    <main>
      <h1>Start</h1>
      <input
        aria-label="Name"
        value={name}
        onChange={(event) => {
          setName(event.target.value)
          effects.typed = event.target.value
        }}
      />
      {name && <p>Hello {name}</p>}
      <button
        type="button"
        onClick={async () => {
          const { n } = (await (await fetch('/api/answer')).json()) as { n: number }
          setAnswered(n)
          effects.answered = n
        }}
      >
        Load
      </button>
      {answered !== null && <p>Answered {answered}</p>}
      <button
        type="button"
        onClick={async () => {
          setConfirm('waiting')
          await gate('wallet')
          setConfirm('done')
          effects.confirmed = true
        }}
      >
        Confirm
      </button>
      {confirm === 'waiting' && <p>Waiting</p>}
      {confirm === 'done' && <p>Confirmed</p>}
      {escaped && <p>Escaped</p>}
      <a href={DOCS}>Docs</a>
      <button type="button" onClick={() => handoffs.push('host:sign-in')}>
        Sign in
      </button>
    </main>
  )
}

/** The focus ring as each control reports it when focused: a click draws none, Tab does. */
function Focus() {
  const [said, setSaid] = useState('Nothing focused')
  const report = (label: string) => (event: FocusEvent<HTMLButtonElement>) =>
    setSaid(`${label} ${event.currentTarget.matches(':focus-visible') ? 'with' : 'without'} ring`)
  return (
    <main>
      <button type="button" onFocus={report('First')}>
        First
      </button>
      <button type="button" onFocus={report('Second')}>
        Second
      </button>
      <p>{said}</p>
    </main>
  )
}

/** Says how it was pressed: a phone's flow taps, a desktop's clicks. */
function Pointer() {
  const [by, setBy] = useState('')
  return (
    <main>
      <h1>Start</h1>
      <button type="button" onPointerDown={(event) => setBy(event.pointerType)}>
        Press
      </button>
      {by && <p>Pressed by {by}</p>}
    </main>
  )
}

/** What the page's origin kept from before: a flow starts with none. */
function Fresh() {
  const [before] = useState(() => localStorage.getItem('visited'))
  useLayoutEffect(() => localStorage.setItem('visited', 'yes'), [])
  return (
    <main>
      <h1>Start</h1>
      <p>{before ? 'Visited before' : 'First visit'}</p>
    </main>
  )
}

/** Fails as its gate is released, once its step is captured. */
function Late() {
  useLayoutEffect(() => {
    gates.set('late', () => console.error('The release broke something'))
  }, [])
  return (
    <main>
      <h1>Start</h1>
    </main>
  )
}

function NoisyEffects() {
  useLayoutEffect(() => {
    onEffects = () => console.error('Reading the effects broke something')
  }, [])
  return (
    <main>
      <h1>Start</h1>
    </main>
  )
}

function Clicks({ children, onClick }: { children?: ReactNode; onClick?: () => void }) {
  const [clicked, setClicked] = useState(false)
  return (
    <main>
      <h1>Start</h1>
      <button
        type="button"
        onClick={() => {
          setClicked(true)
          effects.clicked = 1
          onClick?.()
        }}
      >
        Go
      </button>
      {clicked && <p>Elsewhere</p>}
      {children}
    </main>
  )
}

const leakPort = () => new URLSearchParams(location.search).get('leak')

const PAGES: Record<string, () => ReactNode> = {
  walk: () => <Walk />,
  focus: () => <Focus />,
  plain: () => <Clicks />,
  pointer: () => <Pointer />,
  fresh: () => <Fresh />,
  twins: () => (
    <Clicks>
      <button type="button">Twin</button>
      <button type="button">Twin</button>
    </Clicks>
  ),
  disabled: () => (
    <Clicks>
      <button type="button" disabled>
        Off
      </button>
    </Clicks>
  ),
  covered: () => (
    <Clicks>
      <button type="button">Under</button>
      <div data-testid="veil" style={{ position: 'fixed', inset: 0, background: 'transparent' }} />
    </Clicks>
  ),
  link: () => (
    <Clicks>
      <a href={DOCS}>Docs</a>
    </Clicks>
  ),
  unanswered: () => <Clicks onClick={() => void fetch('/api/unknown').catch(() => undefined)} />,
  leak: () => (
    <Clicks
      onClick={() =>
        void fetch(`http://127.0.0.1:${leakPort()}/hit`).catch(() => {
          effects.leak = 'failed'
          document.body.insertAdjacentHTML('beforeend', '<p>Leak failed</p>')
        })
      }
    />
  ),
  noisy: () => <Clicks onClick={() => console.error('The click broke something')} />,
  popup: () => <Clicks onClick={() => void window.open(DOCS, '_blank')} />,
  late: () => <Late />,
  'noisy-effects': () => <NoisyEffects />
}

const START = { id: 'start', title: 'The page', shows: ['Start'] }
const GO = { click: { role: 'button', name: 'Go' } }
const click = (name: string) => ({ click: { role: 'button', name } })

const FLOWS: (CaptureFlowInfo & { page: string })[] = [
  {
    id: 'test/flow/walk',
    page: 'walk',
    title: 'Every kind of step',
    answers: [{ path: '/api/answer', body: { n: 7 } }],
    effects: { typed: 'Ada', answered: 7, confirmed: true, escaped: true },
    steps: [
      START,
      {
        id: 'typed',
        title: 'Typed',
        act: { type: { role: 'textbox', name: 'Name', text: 'Ada' } },
        shows: ['Hello Ada']
      },
      { id: 'answered', title: 'Answered', act: click('Load'), shows: ['Answered 7'] },
      {
        id: 'waiting',
        title: 'Held',
        act: click('Confirm'),
        shows: ['Waiting'],
        release: 'wallet'
      },
      { id: 'confirmed', title: 'Released', shows: ['Confirmed'] },
      { id: 'escaped', title: 'Escaped', act: { press: 'Escape' }, shows: ['Escaped'] },
      {
        id: 'left',
        title: 'Left',
        act: { click: { role: 'link', name: 'Docs' } },
        shows: ['Escaped'],
        handoff: 'https://docs.example.com/guide'
      }
    ]
  },
  {
    id: 'test/flow/host',
    page: 'walk',
    title: 'A host callback',
    steps: [
      START,
      {
        id: 'host',
        title: 'Host',
        act: click('Sign in'),
        shows: ['Start'],
        handoff: 'host:sign-in'
      }
    ]
  },
  {
    id: 'test/flow/focus',
    page: 'focus',
    title: 'Focus by pointer and by key',
    steps: [
      { id: 'start', title: 'The page', shows: ['Nothing focused'] },
      { id: 'clicked', title: 'Clicked', act: click('First'), shows: ['First without ring'] },
      { id: 'tabbed', title: 'Tabbed', act: { press: 'Tab' }, shows: ['Second with ring'] }
    ]
  },
  {
    id: 'test/flow/tapped',
    page: 'pointer',
    title: 'Pressed on a phone',
    steps: [
      START,
      { id: 'pressed', title: 'Pressed', act: click('Press'), shows: ['Pressed by touch'] }
    ]
  },
  {
    id: 'test/flow/clicked',
    page: 'pointer',
    title: 'Pressed on a desktop',
    steps: [
      START,
      { id: 'pressed', title: 'Pressed', act: click('Press'), shows: ['Pressed by mouse'] }
    ]
  },
  {
    id: 'test/flow/fresh',
    page: 'fresh',
    title: 'A page with nothing kept',
    steps: [{ id: 'start', title: 'The page', shows: ['First visit'] }]
  },
  {
    id: 'test/flow/popup',
    page: 'popup',
    title: 'A window the page opens',
    steps: [
      START,
      {
        id: 'go',
        title: 'Go',
        act: GO,
        shows: ['Elsewhere'],
        handoff: 'https://docs.example.com/guide'
      }
    ]
  },
  {
    id: 'test/flow/missing-target',
    page: 'plain',
    title: 'A target the page lacks',
    steps: [START, { id: 'nowhere', title: 'Nowhere', act: click('Nowhere'), shows: ['Start'] }]
  },
  {
    id: 'test/flow/ambiguous',
    page: 'twins',
    title: 'Two targets of one name',
    steps: [START, { id: 'twin', title: 'Twin', act: click('Twin'), shows: ['Start'] }]
  },
  {
    id: 'test/flow/disabled',
    page: 'disabled',
    title: 'A disabled target',
    steps: [START, { id: 'off', title: 'Off', act: click('Off'), shows: ['Start'] }]
  },
  {
    id: 'test/flow/covered',
    page: 'covered',
    title: 'A target under something else',
    steps: [START, { id: 'under', title: 'Under', act: click('Under'), shows: ['Start'] }]
  },
  {
    id: 'test/flow/never-shown',
    page: 'plain',
    title: 'A text the step never shows',
    steps: [START, { id: 'go', title: 'Go', act: GO, shows: ['Arrived'] }]
  },
  {
    id: 'test/flow/early-handoff',
    page: 'link',
    title: 'Leaving the app on a step that does not hand off',
    steps: [
      START,
      {
        id: 'docs',
        title: 'Docs',
        act: { click: { role: 'link', name: 'Docs' } },
        shows: ['Start']
      }
    ]
  },
  {
    id: 'test/flow/wrong-handoff',
    page: 'link',
    title: 'Leaving for another place than the step says',
    steps: [
      START,
      {
        id: 'docs',
        title: 'Docs',
        act: { click: { role: 'link', name: 'Docs' } },
        shows: ['Start'],
        handoff: 'https://docs.example.com/other'
      }
    ]
  },
  {
    id: 'test/flow/no-handoff',
    page: 'plain',
    title: 'A step that says it hands off and stays',
    steps: [
      START,
      {
        id: 'go',
        title: 'Go',
        act: GO,
        shows: ['Elsewhere'],
        handoff: 'https://docs.example.com/guide'
      }
    ]
  },
  {
    id: 'test/flow/unanswered',
    page: 'unanswered',
    title: 'A request the scenario does not answer',
    steps: [START, { id: 'go', title: 'Go', act: GO, shows: ['Elsewhere'] }]
  },
  {
    id: 'test/flow/leak',
    page: 'leak',
    title: 'A request to another origin',
    steps: [START, { id: 'go', title: 'Go', act: GO, shows: ['Leak failed'] }]
  },
  {
    id: 'test/flow/noisy',
    page: 'noisy',
    title: 'A console error',
    steps: [START, { id: 'go', title: 'Go', act: GO, shows: ['Elsewhere'] }]
  },
  {
    id: 'test/flow/late',
    page: 'late',
    title: 'An error once the last step is captured',
    steps: [{ ...START, release: 'late' }]
  },
  {
    id: 'test/flow/noisy-effects',
    page: 'noisy-effects',
    title: 'An error as its effects are read',
    steps: [START],
    effects: {}
  },
  {
    id: 'test/flow/wrong-effects',
    page: 'plain',
    title: 'Doing other than the flow says',
    effects: { clicked: 2 },
    steps: [START, { id: 'go', title: 'Go', act: GO, shows: ['Elsewhere'] }]
  }
]

function Mounted({ children, onMounted }: { children: ReactNode; onMounted: () => void }) {
  useLayoutEffect(onMounted, [onMounted])
  return children
}

const root = createRoot(document.getElementById('root')!)
// The flows as the runner reads them: without the page each one mounts.
window.captureFlows = () =>
  FLOWS.map(({ id, title, steps, answers, effects: expected }) => ({
    id,
    title,
    steps,
    answers,
    effects: expected
  }))
window.captureMount = (id) => {
  const flow = FLOWS.find((candidate) => candidate.id === id)
  if (!flow) return Promise.reject(new Error(`No capture flow ${id}`))
  return new Promise((resolve) =>
    root.render(<Mounted onMounted={() => resolve()}>{PAGES[flow.page]!()}</Mounted>)
  )
}
window.captureRelease = (name) => {
  gates.get(name)?.()
  gates.delete(name)
}
window.captureHandoffs = () => [...handoffs]
window.captureEffects = () => {
  onEffects?.()
  return effects
}
