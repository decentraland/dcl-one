// Writes what was done in a session as a scenario, so it can be checked, measured and compared again.
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { redactLine } from '../driver/console.ts'
import { PACKAGE_ROOT } from '../driver/paths.ts'

export type Step =
  | { kind: 'go'; place: string; first: boolean }
  | { kind: 'line'; line: string }
  | { kind: 'code'; code: string; expression: boolean }
  | { kind: 'profile'; name: string; holdSeconds: number; steps: Step[] }

const CONTEXT = ['explorer', 'params', 'enter', 'travel', 'phase', 'lines', 'sample', 'artifact', 'restore', 'open', 'targets', 'cdp']

const quoted = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
/** Leaves the credentials out of a text, those the client was given included. */
type Redact = (text: string) => string

/** Text in backquotes keeps its lines as they are. */
const indented = (code: string, indent: string): string => (code.includes('`') ? code : code.replace(/^(?=.)/gm, indent))

function linesOf(step: Step, indent: string, redact: Redact): string[] {
  const isSecret = (text: string): boolean => redact(redactLine(text)) !== text
  switch (step.kind) {
    case 'go':
      return [`${indent}await ${step.first ? 'enter' : 'travel'}(place(${quoted(step.place)}))`]
    case 'line':
      return [isSecret(step.line) ? `${indent}// left out: a line with a credential` : `${indent}await explorer.run(${quoted(step.line)})`]
    case 'code':
      if (isSecret(step.code)) return [`${indent}// left out: a step with a credential`]
      if (!step.expression) {
        // its names are its own, and a return ends only it
        const [begin, end] = /\breturn\b/.test(step.code) ? ['await (async () => {', '})()'] : ['{', '}']
        return [`${indent}${begin}`, indented(step.code, `${indent}  `), `${indent}${end}`]
      }
      if (/^await\s/.test(step.code)) return [`${indent}${step.code}`]
      // a comment at its end would take the bracket with it
      return [`${indent}await (${step.code}${step.code.includes('//') ? `\n${indent}` : ''})`]
    case 'profile': {
      const hold = step.holdSeconds > 0 ? `{ holdSeconds: ${step.holdSeconds} }` : '{}'
      if (step.steps.length === 0) return [`${indent}await phase(${quoted(step.name)}, ${hold})`]
      return [`${indent}await phase(${quoted(step.name)}, ${hold}, async () => {`, ...step.steps.flatMap((one) => linesOf(one, `${indent}  `, redact)), `${indent}})`]
    }
  }
}

/** What the scenario file `file` says for these steps. */
export function scenarioOf(steps: readonly Step[], file: string, redact: Redact): string {
  const body = steps.flatMap((step) => linesOf(step, '    ', redact)).join('\n')
  const uses = (name: string): boolean => new RegExp(`(?<![\\w$'"]|(?<!\\.\\.)\\.)${name}(?![\\w$])`).test(body)
  // a drive of its own has no relative path to this package
  const from = (module: string): string => {
    const relative = path.relative(path.dirname(file), path.join(PACKAGE_ROOT, 'driver', module))
    return quoted(path.isAbsolute(relative) ? pathToFileURL(relative).href : `./${relative.split(path.sep).join('/')}`.replace(/^\.\/\.\.\//, '../'))
  }
  const waits = ['sleep', 'until'].filter(uses)
  return [
    ...(uses('place') ? [`import { place } from ${from('places.ts')}`] : []),
    `import { defineScenario } from ${from('scenario.ts')}`,
    ...(waits.length > 0 ? [`import { ${waits.join(', ')} } from ${from('wait.ts')}`] : []),
    '',
    'export default defineScenario({',
    `  name: ${quoted(path.basename(file).replace(/\.[a-z]+$/, '').replace(/[-_]+/g, ' '))},`,
    `  async run({ ${CONTEXT.filter(uses).join(', ')} }) {`,
    ...(uses('vars') ? ['    const vars: Record<string, any> = {}'] : []),
    body,
    '  }',
    '})',
    ''
  ].join('\n')
}

/** Write the steps to `file`, which must not be there yet. */
export async function saveScenario(steps: readonly Step[], file: string, redact: Redact): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  // a module's relative imports start at its real folder, such as /private/tmp for /tmp
  const real = path.join(await realpath(path.dirname(file)), path.basename(file))
  await writeFile(real, scenarioOf(steps, real, redact), { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'EEXIST' ? new Error(`${file} is there already: give another name`) : error
  })
}
