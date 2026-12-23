// One page from the records of one run or more: it loads nothing and needs no server.
import { html, Html } from './html.ts'
import { differences, isCold, type RunRecord } from './record.ts'
import { WARMUP_VISITS } from './stats.ts'
import { phaseRows, signed, type Visits, visitsOf, whole } from './summary.ts'

export interface NamedRun {
  name: string
  record: RunRecord
}

/** As many colours as can be told apart. */
export const MAX_BUILDS = 8

const MEASURES = [
  { measure: 'engine', title: 'Engine' },
  { measure: 'page', title: 'Page process' }
] as const

interface Series {
  run: string
  build: string
  color: number
  visits: Visits
}

/** The build a run opened: two builds of one revision differ in their engine's digest. */
export function buildOf({ client }: RunRecord): string {
  const revision = client.version.replace(/^bevy-web-([0-9a-f]{7})[0-9a-f]*$/, '$1')
  return [client.target === 'deployed' ? 'live page' : 'build', revision, client.engine?.slice(0, 6)].filter(Boolean).join(' ')
}

const WIDTH = 640
const HEIGHT = 240
const PLOT = { left: 52, right: WIDTH - 56, top: 12, bottom: HEIGHT - 28 }

/** Round steps that cover `min` to `max`. */
export function ticks(min: number, max: number, about = 4): number[] {
  const rough = Math.max(max - min, 1) / about
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((m) => m * power).find((candidate) => candidate >= rough)!
  const first = Math.floor(min / step)
  const last = Math.max(Math.ceil(max / step), first + 1)
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step)
}

/** One place's memory at each visit, a line for each run. */
function chart(place: string, series: readonly Series[], domain: readonly number[]): Html {
  const count = Math.max(...series.map(({ visits }) => visits.values.length))
  const [low, high] = [domain[0]!, domain.at(-1)!]
  const x = (visit: number): number => PLOT.left + ((PLOT.right - PLOT.left) * (visit + 0.5)) / count
  const y = (value: number): number => PLOT.bottom - ((PLOT.bottom - PLOT.top) * (value - low)) / (high - low)
  const at = (value: number): string => value.toFixed(1)
  const half = (PLOT.right - PLOT.left) / count / 2
  const labelled: number[] = []
  return html`<figure>
<figcaption>${place}</figcaption>
<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="group" aria-label="${place}: MiB at each visit">
<rect class="warmup" x="${PLOT.left}" y="${PLOT.top}" width="${at(half * 2 * Math.min(WARMUP_VISITS, count))}" height="${PLOT.bottom - PLOT.top}"/>
<text class="note" x="${PLOT.left + 6}" y="${PLOT.bottom - 6}">caches fill</text>
${domain.map((tick) => html`<line class="grid" x1="${PLOT.left}" x2="${PLOT.right}" y1="${at(y(tick))}" y2="${at(y(tick))}"/><text class="tick" text-anchor="end" x="${PLOT.left - 8}" y="${at(y(tick) + 4)}">${whole(tick)}</text>`)}
${Array.from({ length: count }, (_, visit) => html`<text class="tick" text-anchor="middle" x="${at(x(visit))}" y="${HEIGHT - 8}">${visit === 0 && 'visit '}${visit + 1}</text>`)}
${series.map(({ color, visits: { values } }) => {
  const points = values.flatMap((value, visit) => (value === null ? [] : [{ x: x(visit), y: y(value), value }]))
  const last = points.at(-1)
  const label = last && !labelled.some((other) => Math.abs(other - last.y) < 14) ? last : undefined
  if (label) labelled.push(label.y)
  return html`<polyline class="run s${color}" points="${points.map((point) => `${at(point.x)},${at(point.y)}`).join(' ')}"/>
${points.map((point) => html`<circle class="dot s${color}" cx="${at(point.x)}" cy="${at(point.y)}" r="4"/>`)}
${label && html`<text class="value" x="${at(label.x + 10)}" y="${at(label.y + 4)}">${whole(label.value)}</text>`}`
})}
${Array.from({ length: count }, (_, visit) => {
  const read = series.flatMap(({ run, color, visits: { values } }) => (values[visit] == null ? [] : [{ run, color, value: whole(values[visit]) }]))
  const spoken = read.map(({ run, value }) => `${run} ${value} MiB`).join(', ')
  return html`<g class="visit" tabindex="0" role="img" aria-label="Visit ${visit + 1}: ${spoken}" data-visit="${visit + 1}" data-read="${JSON.stringify(read)}"><line class="cross" x1="${at(x(visit))}" x2="${at(x(visit))}" y1="${PLOT.top}" y2="${PLOT.bottom}"/><rect class="hit" x="${at(x(visit) - half)}" y="0" width="${at(half * 2)}" height="${HEIGHT}"/></g>`
})}
</svg>
</figure>`
}

function growthTable(places: readonly string[], all: readonly Series[]): Html {
  const engine = all.filter(({ visits }) => visits.measure === 'engine')
  const cell = (found: Series | undefined): string => {
    const grown = found?.visits.growth
    return grown ? `${signed(grown.perVisit)} (${signed(grown.total)} over ${grown.visits})` : 'too few visits'
  }
  return html`<table>
<thead><tr><th>Phase</th><th>Build</th><th>Run</th><th class="n">Engine, MiB a visit</th><th class="n">Page process, MiB a visit</th></tr></thead>
<tbody>${places.flatMap((place) => engine.filter(({ visits }) => visits.place === place)).map((one) => {
  const page = all.find(({ run, visits }) => visits.measure === 'page' && run === one.run && visits.place === one.visits.place)
  return html`<tr><td>${one.visits.place}</td><td><i class="key s${one.color}"></i>${one.build}</td><td>${one.run}</td><td class="n">${cell(one)}</td><td class="n">${cell(page)}</td></tr>`
})}</tbody></table>`
}

function runsTable(runs: readonly NamedRun[]): Html {
  const share = ({ phases }: RunRecord): string => {
    const sum = (key: string): number => phases.reduce((total, { readings }) => total + (readings?.[key]?.value ?? 0), 0)
    return sum('sceneFiles') > 0 ? `${whole(sum('sceneFilesConverted'))} of ${whole(sum('sceneFiles'))}` : '-'
  }
  return html`<table>
<thead><tr><th>Run</th><th>Build</th><th>Started</th><th>Result</th><th>Page</th><th class="n">Load a core</th><th class="n">Scene files converted</th><th>Browser</th><th>Machine</th></tr></thead>
<tbody>${runs.map(({ name, record }) => {
  const { settings: { view, headless, gpu }, load, machine, client } = record
  return html`<tr><td>${name}</td><td>${buildOf(record)}</td><td>${record.startedAt.replace('T', ' ').slice(0, 16)} UTC</td><td>${record.error ? 'failed' : 'passed'}</td><td>${view.width}x${view.height} at ${view.pixelRatio}${headless && ', no window'}</td><td class="n">${load.before ?? '-'} to ${load.after ?? '-'}</td><td class="n">${share(record)}</td><td>${client.browser}</td><td>${machine.cpu}, ${machine.memoryGiB} GiB, ${machine.os}<br>${gpu}</td></tr>`
})}</tbody></table>`
}

function phasesTable(record: RunRecord): Html {
  const [titles, ...rows] = phaseRows(record.phases)
  const cells = (row: readonly string[], tag: 'td' | 'th'): Html[] => row.map((cell, column) => (tag === 'th' ? html`<th${column > 0 && html` class="n"`}>${cell}</th>` : html`<td${column > 0 && html` class="n"`}>${cell}</td>`))
  return html`<table><thead><tr>${cells(titles!, 'th')}</tr></thead><tbody>${rows.map((row) => html`<tr>${cells(row, 'td')}</tr>`)}</tbody></table>`
}

function notices(runs: readonly NamedRun[]): Html[] {
  const told = (label: string, text: string): Html => html`<li><strong>${label}</strong> ${text}</li>`
  const differ = differences(runs.map(({ record }) => record))
  return [
    ...runs.flatMap(({ name, record }) => [
      ...(record.error ? [told('Failed', `${name}: ${record.error}`)] : []),
      ...record.invalid.map((reason) => told('Not comparable', `${name}: ${reason}`)),
      ...(isCold(record) ? [told('First visit', `${name} downloaded a fifth of its files or more. Run it again before you compare it.`)] : []),
      ...record.notes.map((note) => told('Not read', `${name}: ${note}`))
    ]),
    ...(differ.length > 0 ? [told('Run differently', `these runs differ in more than their build. ${differ.join('; ')}`)] : [])
  ]
}

export function reportPage(runs: readonly NamedRun[]): string {
  const builds = [...new Set(runs.map(({ record }) => buildOf(record)))]
  if (builds.length > MAX_BUILDS) throw new Error(`these runs are of ${builds.length} builds; a page shows ${MAX_BUILDS} at most`)
  const all = runs.flatMap(({ name, record }): Series[] => visitsOf(record.phases).map((visits) => ({ run: name, build: buildOf(record), color: builds.indexOf(buildOf(record)) + 1, visits })))
  const places = [...new Set(all.map(({ visits }) => visits.place))]
  const scenarios = [...new Set(runs.map(({ record }) => record.scenario))].join(', ')
  const told = notices(runs)
  const charts = MEASURES.map(({ measure }) => {
    const series = all.filter(({ visits }) => visits.measure === measure)
    const values = series.flatMap(({ visits }) => visits.values.filter((value) => value !== null))
    if (values.length === 0) return html`<p class="charts" data-measure="${measure}">It was not read.</p>`
    const domain = ticks(Math.min(...values), Math.max(...values))
    return html`<div class="charts" data-measure="${measure}">${places.map((place) => chart(place, series.filter(({ visits }) => visits.place === place), domain))}</div>`
  })
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${scenarios}: ${runs.length} run${runs.length > 1 && 's'}</title>
<style>${CSS}</style>
</head>
<body>
<h1>${scenarios}</h1>
<p class="lead">${runs.length} run${runs.length > 1 && 's'} of ${builds.join(', ')}</p>
${told.length > 0 && html`<ul class="notices">${told}</ul>`}
${places.length > 0 && html`<section>
<h2>Memory from visit to visit</h2>
<fieldset><legend>MiB in use by the</legend>${MEASURES.map(({ measure, title }, i) => html`<label><input type="radio" name="measure" value="${measure}"${i === 0 && html` checked`}> ${title}</label>`)}</fieldset>
${builds.length > 1 && html`<ul class="legend">${builds.map((build, i) => html`<li><i class="key s${i + 1}"></i>${build}</li>`)}</ul>`}
${charts}
<h3>Growth</h3>
<p>The middle slope between the visits after the first ${WARMUP_VISITS}. Growth is not a leak yet: compare it with the growth of a build you trust.</p>
<div class="wide">${growthTable(places, all)}</div>
</section>`}
<section>
<h2>Phases</h2>
${runs.map(({ name, record }, i) => html`<details${(i === 0 || record.error) && html` open`}><summary>${name}</summary><div class="wide">${phasesTable(record)}</div></details>`)}
</section>
<section>
<h2>Runs</h2>
<div class="wide">${runsTable(runs)}</div>
<p>One run is one sample: two runs of the same build differ, so a difference between two single runs proves nothing.</p>
</section>
<div id="tip" role="status" hidden></div>
<script>${SCRIPT}</script>
</body>
</html>
`.text
}

const LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647']
const DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']
const slots = (colors: readonly string[]): string => colors.map((color, i) => `--s${i + 1}:${color}`).join(';')

const CSS = new Html(`
:root{color-scheme:light dark;--surface:#fff;--ink:#191919;--ink-2:#666;--grid:#e4e4e4;--band:#f6f6f6;--alert:#dc3c3d;${slots(LIGHT)}}
@media (prefers-color-scheme:dark){:root{--surface:#191919;--ink:#efefef;--ink-2:#9c9c9c;--grid:#333;--band:#222;${slots(DARK)}}}
body{margin:0 auto;padding:32px 24px 64px;max-width:1360px;background:var(--surface);color:var(--ink);font:15px/1.5 system-ui,sans-serif}
h1{margin:0;font-size:26px;text-transform:capitalize}h2{margin:40px 0 8px;font-size:19px}h3{margin:24px 0 4px;font-size:15px}
p{max-width:75ch;color:var(--ink-2)}.lead{margin:4px 0 0}
.notices{margin:20px 0 0;padding:12px 16px 12px 32px;border-left:3px solid var(--alert)}
fieldset{margin:12px 0;padding:0;border:0}legend{float:left;margin-right:12px;color:var(--ink-2)}label{margin-right:16px}
.legend{display:flex;flex-wrap:wrap;gap:4px 20px;margin:0 0 8px;padding:0;list-style:none}
.key{display:inline-block;width:16px;height:2px;margin-right:8px;vertical-align:middle;background:var(--c)}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(440px,100%),1fr));gap:24px}.charts[hidden]{display:none}
figure{margin:0;min-width:0}figcaption{font-weight:600}svg{display:block;width:100%;height:auto;overflow:visible}
svg text{font-size:12px;fill:var(--ink-2)}svg .value{fill:var(--ink);font-weight:600}
.warmup{fill:var(--band)}.grid{stroke:var(--grid)}.run{fill:none;stroke:var(--c);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.dot{fill:var(--c);stroke:var(--surface);stroke-width:2}.cross{stroke:var(--ink-2);opacity:0}.hit{fill:transparent}
.visit{outline:none}.visit:hover .cross,.visit:focus-visible .cross{opacity:1}
${LIGHT.map((_, i) => `.s${i + 1}{--c:var(--s${i + 1})}`).join('')}
.wide{overflow-x:auto}table{border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
th,td{padding:6px 16px 6px 0;border-bottom:1px solid var(--grid);text-align:left;vertical-align:top;white-space:nowrap}th{color:var(--ink-2);font-weight:500}.n{text-align:right}
summary{padding:6px 0;cursor:pointer;font-weight:600}
#tip{position:fixed;z-index:1;padding:8px 12px;border:1px solid var(--grid);border-radius:6px;background:var(--surface);font-size:13px;pointer-events:none;box-shadow:0 4px 16px #0003}
#tip b{margin-right:8px}#tip span{color:var(--ink-2)}
`)

const SCRIPT = new Html(`
const groups = [...document.querySelectorAll('.charts')]
const show = (measure) => groups.forEach((group) => (group.hidden = group.dataset.measure !== measure))
for (const input of document.querySelectorAll('input[name=measure]')) {
  input.addEventListener('change', () => show(input.value))
  if (input.checked) show(input.value)
}
const tip = document.getElementById('tip')
const add = (parent, tag, text) => { const node = document.createElement(tag); node.textContent = text; parent.append(node); return node }
const open = (visit, x, y) => {
  tip.replaceChildren()
  add(tip, 'div', 'Visit ' + visit.dataset.visit)
  for (const { run, color, value } of JSON.parse(visit.dataset.read)) {
    const row = add(tip, 'div', '')
    add(row, 'i', '').className = 'key s' + color
    add(row, 'b', value + ' MiB')
    add(row, 'span', run)
  }
  tip.hidden = false
  const { width, height } = tip.getBoundingClientRect()
  tip.style.left = Math.max(8, Math.min(x + 16, innerWidth - width - 8)) + 'px'
  tip.style.top = Math.max(8, Math.min(y + 16, innerHeight - height - 8)) + 'px'
}
for (const visit of document.querySelectorAll('.visit')) {
  visit.addEventListener('pointermove', (event) => open(visit, event.clientX, event.clientY))
  visit.addEventListener('focus', () => { const box = visit.getBoundingClientRect(); open(visit, box.right - 16, box.top) })
  for (const end of ['pointerleave', 'blur']) visit.addEventListener(end, () => (tip.hidden = true))
}
`)
