import { readFile } from 'node:fs/promises'
import type { ESTree } from 'rolldown/utils'
import { childNodes, parseSource, type SyntaxNode } from '../syntax.js'
import { diagnostic, type Diagnostic } from './diagnostics.js'

// The subset of a Code Connect template (.figma.ts) this MCP reads statically. Templates are never
// executed here: anything outside this subset is reported instead of guessed.
const SUPPORTED_CONTRACT = 1

type EnumLocal = {
  kind: 'enum'
  local: string
  figmaProperty: string
  values: Record<string, string>
}
type BooleanLocal = {
  kind: 'boolean'
  local: string
  figmaProperty: string
  whenTrue: string
  whenFalse: string
}
type StringLocal = { kind: 'string'; local: string; figmaProperty: string }
type TextLocal = { kind: 'text'; local: string; layer: string }
type MappingLocal = EnumLocal | BooleanLocal | StringLocal | TextLocal

type ParsedMapping = {
  file: string
  header: {
    url?: string
    source?: string
    component?: string
    contract?: string
    states: string[]
  }
  figma?: { fileKey: string; nodeId: string }
  locals: MappingLocal[]
  example?: string
  imports: string[]
  id?: string
  issues: Diagnostic[]
}

const STRING = String.raw`(?:'([^']*)'|"([^"]*)")`
const KEY = String.raw`(?:'([^']*)'|"([^"]*)"|([A-Za-z_][\w-]*))`

function pick(...groups: (string | undefined)[]): string | undefined {
  return groups.find((group) => group !== undefined)
}

function parseHeader(source: string): ParsedMapping['header'] {
  const header: ParsedMapping['header'] = { states: [] }
  for (const match of source.matchAll(/^\/\/\s*(url|source|component|contract|states)=(.*)$/gm)) {
    const [, key, value] = match
    const trimmed = value!.trim()
    if (key === 'states') header.states = trimmed.split(',').map((s) => s.trim())
    else header[key as 'url' | 'source' | 'component' | 'contract'] = trimmed
  }
  return header
}

// Mappings never carry the private Figma file key. Their url names the file through this
// placeholder, which Code Connect resolves at publish time only, outside this tree's code
// (documentUrlSubstitutions).
const FIGMA_FILE_PLACEHOLDER = '<DCL_FIGMA_FILE>'
const LITERAL_FIGMA_URL = 'literal-figma-url'

function parseFigmaUrl(url: string): { fileKey: string; nodeId: string } | undefined {
  const placeholder = /^<DCL_FIGMA_FILE>(?:\/[^?]*)?\?(?:[^#]*&)?node-id=(\d+)[-:](\d+)/.exec(url)
  if (placeholder)
    return { fileKey: FIGMA_FILE_PLACEHOLDER, nodeId: `${placeholder[1]}:${placeholder[2]}` }
  // A literal Figma URL is parsed only so validation can reject it; its key is not kept.
  const literal =
    /figma\.com\/(?:design|file)\/[0-9a-zA-Z]+\/[^?]*\?(?:[^#]*&)?node-id=(\d+)[-:](\d+)/.exec(url)
  return literal ? { fileKey: LITERAL_FIGMA_URL, nodeId: `${literal[1]}:${literal[2]}` } : undefined
}

function parseEntries(body: string): Record<string, string> | undefined {
  const entries: Record<string, string> = {}
  const entry = new RegExp(`${KEY}\\s*:\\s*${STRING}`, 'g')
  let consumed = body.replace(entry, (...m) => {
    const key = pick(m[1], m[2], m[3])
    const value = pick(m[4], m[5])
    if (key !== undefined && value !== undefined) entries[key] = value
    return ''
  })
  consumed = consumed.replace(/[\s,]/g, '')
  return consumed === '' ? entries : undefined
}

function parseLocals(source: string, file: string, issues: Diagnostic[]): MappingLocal[] {
  const locals: MappingLocal[] = []
  const claimed = new Set<number>()

  const claim = (match: RegExpMatchArray) => {
    claimed.add(match.index!)
    return match
  }

  for (const m of source.matchAll(
    new RegExp(String.raw`const (\w+) = instance\.getEnum\(${STRING},\s*\{([\s\S]*?)\}\s*\)`, 'g')
  )) {
    claim(m)
    const values = parseEntries(m[4]!)
    if (!values) {
      issues.push(
        diagnostic('unsupported-construct', `${file}: getEnum values must be string literals`, {
          local: m[1]
        })
      )
      continue
    }
    locals.push({ kind: 'enum', local: m[1]!, figmaProperty: pick(m[2], m[3])!, values })
  }

  for (const m of source.matchAll(
    new RegExp(
      String.raw`const (\w+) = instance\.getBoolean\(${STRING},\s*\{([\s\S]*?)\}\s*\)`,
      'g'
    )
  )) {
    claim(m)
    const values = parseEntries(m[4]!)
    if (!values || values.true === undefined || values.false === undefined) {
      issues.push(
        diagnostic(
          'unsupported-construct',
          `${file}: getBoolean needs a { true, false } map of string literals`,
          { local: m[1] }
        )
      )
      continue
    }
    locals.push({
      kind: 'boolean',
      local: m[1]!,
      figmaProperty: pick(m[2], m[3])!,
      whenTrue: values.true,
      whenFalse: values.false
    })
  }

  for (const m of source.matchAll(
    new RegExp(String.raw`const (\w+) = instance\.getString\(${STRING}\)`, 'g')
  )) {
    claim(m)
    locals.push({ kind: 'string', local: m[1]!, figmaProperty: pick(m[2], m[3])! })
  }

  const layers = new Map<string, string>()
  for (const m of source.matchAll(
    new RegExp(String.raw`const (\w+) = instance\.findText\(${STRING}\)`, 'g')
  )) {
    claim(m)
    layers.set(m[1]!, pick(m[2], m[3])!)
  }
  for (const m of source.matchAll(
    /const (\w+) = (\w+)\.type === 'TEXT' \? \2\.textContent : ''/g
  )) {
    const layer = layers.get(m[2]!)
    if (layer !== undefined) locals.push({ kind: 'text', local: m[1]!, layer })
  }

  const calls = [...source.matchAll(/instance\.(\w+)\(/g)].map((call) => call[1]!)
  const unsupported = calls.filter(
    (name) => !['getEnum', 'getBoolean', 'getString', 'findText'].includes(name)
  )
  if (unsupported.length > 0 || calls.length > claimed.size) {
    issues.push(
      diagnostic(
        'unsupported-construct',
        `${file}: template uses constructs this reader does not support${unsupported.length ? ` (${[...new Set(unsupported)].join(', ')})` : ' (a call outside a plain const declaration)'}`
      )
    )
  }
  if (/figma\.(?!selectedInstance|code\b|tsx\b|html\b)\w+/.test(source)) {
    issues.push(
      diagnostic(
        'unsupported-construct',
        `${file}: only figma.selectedInstance and figma.tsx/code/html are supported`
      )
    )
  }
  return locals
}

// A text placeholder is written into the example with its HTML entities escaped (`resolve.ts`). That makes it inert
// as element text and as an ordinary attribute value. It does not where the text is read as code or as a URL: the
// body of a script or style element, and an attribute that holds a URL, CSS or an event handler.
const RAW_TEXT_ELEMENT = /^(?:script|style)$/i
// On a host element the attribute name decides what the browser does with the text, so the refusal there is a
// boundary: every name that starts with `on`, in any letter case (HTML reads `onclick`, `onClick` and `ONCLICK` as the
// same handler), and the names that hold a URL or CSS, with the ones React and a router give them (`xlinkHref`, `to`).
// The URL names are not exhaustive: `cite`, `ping`, `background`, `manifest` and the values of an SVG animation also
// name a URL.
const HOST_ACTIVE_ATTRIBUTE =
  /^(?:on|(?:(?:xlink:?)?href|src|srcset|srcdoc|action|formaction|poster|data|to|style)$)/i
// On a component of a `figma.tsx` example a prop name catches mistakes and is not a boundary: the component decides
// what a prop does, and the protections are the entity escaping, the review of the mapping, the consumer's type check,
// and React, which drops a string given as a handler and a `javascript:` URL. Refused there are the names a component
// passes on to a host element by convention: `on` followed by a capital, and the URL and CSS props in React's
// spelling. Every other name (`online`, `onboardingTitle`, `to`, `data`) is a prop like any other.
const COMPONENT_ACTIVE_PROP =
  /^(?:on[A-Z]|(?:href|xlinkHref|src|srcSet|srcDoc|action|formAction|poster|style)$)/

function attributeName({ name }: ESTree.JSXAttribute): string {
  return name.type === 'JSXIdentifier' ? name.name : `${name.namespace.name}:${name.name.name}`
}

// A capital initial or a member (`Tabs.Item`) names a component. Every other element is a host element, and so is
// every element of a `figma.code` or `figma.html` example, where the letter case of a tag means nothing.
function isComponent(kind: string | undefined, element: SyntaxNode | undefined): boolean {
  if (kind !== 'tsx' || element?.type !== 'JSXOpeningElement') return false
  const { name } = element
  return (
    name.type === 'JSXMemberExpression' ||
    (name.type === 'JSXIdentifier' && /^[A-Z]/.test(name.name))
  )
}

function isActiveAttribute(name: string, component: boolean): boolean {
  return (component ? COMPONENT_ACTIVE_PROP : HOST_ACTIVE_ATTRIBUTE).test(name)
}

function parseMappingSource(raw: string, file: string): ParsedMapping {
  const issues: Diagnostic[] = []
  const header = parseHeader(raw)
  // Header lines are metadata, not template code; leaving them in would trip the construct checks.
  const source = raw.replace(/^\/\/.*$/gm, '')
  const figma = header.url ? parseFigmaUrl(header.url) : undefined
  if (!figma) {
    issues.push(
      diagnostic(
        'unsupported-construct',
        `${file}: missing or unreadable "// url=" Figma link with a node-id`
      )
    )
  }

  const [, kind, example] = /example:\s*figma\.(tsx|code|html)`([\s\S]*?)`/.exec(source) ?? []
  const importsBlock = /imports:\s*\[([\s\S]*?)\]/.exec(source)?.[1]
  const imports = importsBlock
    ? [...importsBlock.matchAll(new RegExp(STRING, 'g'))].map((m) => pick(m[1], m[2])!)
    : []
  // The generator writes the id with JSON.stringify (double quotes); a hand-written mapping may use single quotes.
  const idMatch = new RegExp(String.raw`\bid:\s*${STRING}`).exec(source)
  const id = (idMatch?.[1] ?? idMatch?.[2]) || undefined
  if (example === undefined) {
    issues.push(diagnostic('unsupported-construct', `${file}: no figma.tsx/code example found`))
  }

  const locals = parseLocals(source, file, issues)
  const substitutions = [...(example ?? '').matchAll(/\$\{([^}]+)\}/g)]
  const template = (example ?? '').replace(/\$\{[^}]+\}/g, (match) => 'X'.repeat(match.length))
  const placed = substitutions.filter((match) => {
    const local = locals.find((item) => item.local === match[1]!.trim())
    return local?.kind === 'text' || local?.kind === 'string'
  })
  // The example is parsed as written, one expression: a text placeholder is placed only in a tree the parser accepts.
  const { program, errors } = parseSource('usage.tsx', template)
  // An attribute whose whole value is a placeholder that is not text (`selected=${selected}`) never parses, and the
  // parser's message carries no position: the refusal names the attribute instead.
  const [valueless] = substitutions.flatMap((match) => {
    const name = /[\w:.-]+=$/.exec(example!.slice(0, match.index))
    return name && !placed.includes(match) ? [`${name[0]}${match[0]}`] : []
  })
  if (placed.length && errors.length)
    issues.push(
      diagnostic(
        'unsupported-construct',
        `${file}: the example does not parse, so its text placeholders cannot be placed: ${
          valueless
            ? `the whole value of \`${valueless}\` is a placeholder that is not text. Write the whole attribute in the enum value (for example \` selected={true}\`) and keep only the placeholder in the example`
            : errors[0]
        }`
      )
    )
  else
    for (const match of placed) {
      // The nodes that hold the placeholder, from the innermost one outwards.
      const holders = (node: SyntaxNode): SyntaxNode[] => {
        if (node.start > match.index || node.end < match.index + match[0].length) return []
        for (const child of childNodes(node)) {
          const found = holders(child)
          if (found.length) return [...found, node]
        }
        return [node]
      }
      const [node, parent, ...ancestors] = holders(program)
      const attribute = parent?.type === 'JSXAttribute' ? parent : undefined
      if (
        !node ||
        !(
          node.type === 'JSXText' ||
          (node.type === 'Literal' && typeof node.value === 'string' && attribute)
        )
      )
        issues.push(
          diagnostic(
            'unsupported-construct',
            `${file}: text placeholders are supported only in JSX text or quoted attributes, not JavaScript expressions`
          )
        )
      else if (
        attribute
          ? isActiveAttribute(attributeName(attribute), isComponent(kind, ancestors[0]))
          : [parent, ...ancestors].some(
              (holder) =>
                holder?.type === 'JSXElement' &&
                holder.openingElement.name.type === 'JSXIdentifier' &&
                RAW_TEXT_ELEMENT.test(holder.openingElement.name.name)
            )
      )
        issues.push(
          diagnostic(
            'unsupported-construct',
            `${file}: text placeholders are not supported in a script or style element, nor in a URL, style or event handler attribute`
          )
        )
    }
  return {
    file,
    header,
    figma,
    locals,
    example,
    imports,
    id,
    issues
  }
}

async function readMappingFile(file: string): Promise<ParsedMapping> {
  return parseMappingSource(await readFile(file, 'utf8'), file)
}

export {
  FIGMA_FILE_PLACEHOLDER,
  SUPPORTED_CONTRACT,
  parseFigmaUrl,
  parseMappingSource,
  readMappingFile
}
export type { MappingLocal, ParsedMapping }
