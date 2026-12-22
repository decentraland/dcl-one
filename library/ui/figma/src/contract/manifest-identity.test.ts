import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createRuntime } from '../runtime.js'
import { resolveBatch } from './batch.js'
import type { FigmaSet } from './figma-index.js'
import { MANIFEST_FILE, loadMappingManifest, manifestPath } from './mapping-manifest.js'
import {
  checkMappingsReport,
  loadSource,
  resolveComponent,
  type ResolveContext
} from './resolve.js'
import { buttonSet, makeConsumer, makeLibrary, mappingSource } from './test-fixtures.js'

type Result = Awaited<ReturnType<typeof resolveComponent>>
type Props = Record<string, string>

const created: string[] = []

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

// What a caller acts on: the component and its usage, or the codes of a refusal.
const answer = (result: Result) =>
  result.ok
    ? { component: result.resolved.component.exportName, usage: result.resolved.usage }
    : { errors: result.errors.map((error) => error.code) }
const warning = (result: Result, code: string) => result.warnings.find((w) => w.code === code)

describe('a component set name without a capture', () => {
  // The design's name for the set is none of the names the mapping declares, and the mapping reads Kind and Blocked
  // and declares Hover, so Tone is a property it ignores.
  const set: FigmaSet = {
    ...buttonSet,
    name: 'button-contained ',
    variants: [
      {
        id: '1:2',
        name: 'Kind=Primary,Tone=Dark',
        props: { Kind: 'Primary', Tone: 'Dark' }
      },
      {
        id: '1:3',
        name: 'Kind=Secondary,Tone=Dark',
        props: { Kind: 'Secondary', Tone: 'Dark' }
      }
    ]
  }
  const props = { Kind: 'Secondary', Tone: 'Dark' }
  let mappingRoot: string

  const write = (text: string) => writeFile(manifestPath(mappingRoot), text)
  const track = (...sets: FigmaSet[]) => write(JSON.stringify({ schema: 1, sets }))
  const resolve = (name: string, variantProperties?: Props, extra: Partial<ResolveContext> = {}) =>
    resolveComponent({ mappingRoot, figmaSets: [], ...extra }, { name, variantProperties })

  beforeEach(async () => {
    const made = await makeLibrary()
    created.push(made.root)
    mappingRoot = made.mappingRoot
  })

  describe('when it is exactly a tracked name with exactly one of its variants', () => {
    let result: Result
    beforeEach(async () => {
      await track(set)
      result = await resolve(set.name, props)
    })

    it('should give the answer the node id gives', async () => {
      const byId = await resolveComponent(
        { mappingRoot, figmaSets: [] },
        { nodeId: set.setId, variantProperties: props }
      )

      expect(answer(result)).toEqual({
        component: 'Button',
        usage: '<Button kind="secondary">Label</Button>'
      })
      expect(answer(result)).toEqual(answer(byId))
    })

    it('should warn that the manifest identified it by name', () => {
      expect(warning(result, 'identity-name-match')?.details).toEqual({
        name: 'button-contained ',
        matchedBy: 'manifest',
        component: 'Button'
      })
    })

    it('should warn about the property the mapping does not read', () => {
      expect(warning(result, 'unmapped-figma-property')?.details).toMatchObject({
        property: 'Tone'
      })
    })
  })

  describe('when the name or the variant properties are not exactly those tracked', () => {
    beforeEach(() => track(set))

    it.each<[string, string, Props | undefined]>([
      ['the name lacks its trailing space', 'button-contained', props],
      ['the name has another case', 'Button-contained ', props],
      ['a value is not one of the design', set.name, { ...props, Tone: 'Light' }],
      ['a property is not one of the design', set.name, { ...props, Size: 'lg' }],
      ['a property is missing', set.name, { Kind: 'Secondary' }],
      ['no property is given', set.name, undefined],
      ['the name is unknown', 'accordion', props]
    ])('should refuse it when %s', async (_label, name, variantProperties) => {
      expect(answer(await resolve(name, variantProperties))).toEqual({
        errors: ['identity-uncertain']
      })
    })
  })

  describe('when a property is named after an Object member', () => {
    it('should refuse it', async () => {
      await track({
        ...set,
        variants: [{ id: '1:2', name: 'Kind=Primary', props: { Kind: 'Primary' } }]
      })

      expect(answer(await resolve(set.name, { toString: 'Primary' }))).toEqual({
        errors: ['identity-uncertain']
      })
    })
  })

  describe('when two tracked sets share the name', () => {
    const twin: FigmaSet = { ...set, setId: '7:7' }

    it('should refuse it while both have the variant, mapped or not', async () => {
      await track(set, twin)

      expect(answer(await resolve(set.name, props))).toEqual({ errors: ['identity-uncertain'] })
    })

    it('should resolve it when only one has the variant', async () => {
      await track(set, { ...twin, variants: [twin.variants[0]!] })

      expect(answer(await resolve(set.name, props))).toMatchObject({ component: 'Button' })
    })
  })

  describe('when no mapping names the tracked set', () => {
    it('should refuse it', async () => {
      await track({ ...set, setId: '7:7' })

      expect(answer(await resolve(set.name, props))).toEqual({ errors: ['identity-uncertain'] })
    })

    it('should still resolve the name when a mapping declares it', async () => {
      const variants = [{ id: '7:8', name: 'Kind=Primary', props: { Kind: 'Primary' } }]
      await track({ ...set, name: 'Button', setId: '7:7', variants })

      const result = await resolve('Button', { Kind: 'Primary' })

      expect(answer(result)).toMatchObject({ component: 'Button' })
      expect(warning(result, 'identity-name-match')?.details?.matchedBy).toBe('component')
    })
  })

  describe('when the tracked set has no variant properties', () => {
    const single: FigmaSet = {
      ...set,
      kind: 'component',
      variants: [{ id: '1:1', name: set.name, props: {} }]
    }
    beforeEach(() => track(single))

    it('should resolve its name alone', async () => {
      expect(answer(await resolve(single.name))).toMatchObject({ component: 'Button' })
    })

    it('should refuse its name with a property', async () => {
      expect(answer(await resolve(single.name, { Tone: 'Dark' }))).toEqual({
        errors: ['identity-uncertain']
      })
    })
  })

  describe('when a tracked name is also the name of another mapping', () => {
    it('should resolve the tracked set', async () => {
      const made = await makeLibrary({
        entry: "export { Button } from './Button'\nexport { Button as Card } from './Button'\n",
        mappings: {
          'Button.figma.ts': mappingSource(),
          'Card.figma.ts': mappingSource({ nodeId: '3-3', component: 'Card', id: 'card' })
        }
      })
      created.push(made.root)
      mappingRoot = made.mappingRoot
      await track({ ...set, name: 'Card' })

      expect(answer(await resolve('Card', { Kind: 'Primary', Tone: 'Dark' }))).toMatchObject({
        component: 'Button'
      })
      expect(answer(await resolve('Card', { Kind: 'Primary' }))).toMatchObject({
        component: 'Card'
      })
    })
  })

  describe('when the library ships no manifest', () => {
    it('should resolve a declared name and refuse the tracked one, with no warning about the manifest', async () => {
      const declared = await resolve('Button', { Kind: 'Primary' })
      const tracked = await resolve(set.name, props)

      expect(warning(declared, 'identity-name-match')?.details?.matchedBy).toBe('component')
      expect(answer(tracked)).toEqual({ errors: ['identity-uncertain'] })
      expect(warning(declared, 'mapping-manifest-unreadable')).toBeUndefined()
      expect(warning(tracked, 'mapping-manifest-unreadable')).toBeUndefined()
    })
  })

  describe.each([
    ['is not JSON', () => write('{ "schema": 1, private-looking'), 'is not valid JSON'],
    ['does not match the schema', () => write('{"schema":2,"sets":[]}'), 'schema at schema'],
    [
      'cannot be read',
      async () => {
        await mkdir(manifestPath(mappingRoot))
      },
      'cannot be read (EISDIR)'
    ]
  ])('when the manifest %s', (_label, damage, problem) => {
    beforeEach(damage)

    it('should resolve a declared name and report the manifest', async () => {
      const result = await resolve('Button', { Kind: 'Primary' })

      expect(answer(result)).toMatchObject({ component: 'Button' })
      expect(warning(result, 'mapping-manifest-unreadable')?.message).toContain(problem)
      expect(warning(result, 'mapping-manifest-unreadable')?.details).toEqual({
        manifest: `fixture-library/${MANIFEST_FILE}`
      })
    })

    it('should report the manifest on a refusal', async () => {
      const result = await resolve(set.name, props)

      expect(answer(result)).toEqual({ errors: ['identity-uncertain'] })
      expect(warning(result, 'mapping-manifest-unreadable')).toBeDefined()
    })

    it('should report the manifest on a mapping check without a capture', async () => {
      const report = await checkMappingsReport({ mappingRoot, figmaSets: [] })

      expect(report.ok).toBe(true)
      expect(report.warnings.map((w) => w.code)).toContain('mapping-manifest-unreadable')
    })

    it('should not read the manifest with a capture', async () => {
      const result = await resolve('Button', { Kind: 'Primary' }, { figmaSets: [buttonSet] })

      expect(warning(result, 'mapping-manifest-unreadable')).toBeUndefined()
    })
  })

  describe('when a consumer resolves against the installed library', () => {
    let installed: ResolveContext
    beforeEach(async () => {
      const consumer = await makeConsumer(path.dirname(mappingRoot))
      created.push(consumer)
      const runtime = await createRuntime({
        cwd: consumer,
        env: {},
        mappingRoot: 'node_modules/fixture-library/src',
        mappingOnly: true
      })
      installed = await runtime.resolveContext()
    })

    it('should resolve the tracked name when the library ships the manifest', async () => {
      await track(set)

      expect(
        answer(await resolveComponent(installed, { name: set.name, variantProperties: props }))
      ).toMatchObject({ component: 'Button' })
    })

    it('should refuse the tracked name when it ships none', async () => {
      expect(
        answer(await resolveComponent(installed, { name: set.name, variantProperties: props }))
      ).toEqual({ errors: ['identity-uncertain'] })
    })
  })
})

describe("the library's own mapped sets", () => {
  // The sets whose name is none of the names their mapping declares, or whose variants hold a property it ignores.
  const NAMED_BY_MANIFEST = [
    'age-rating-tag',
    'button-download',
    'button-friend',
    'credits-balance',
    'input-semi-transparent',
    'input-white',
    'jump-in-button',
    'modal-illustration',
    'nav-bar',
    'nav-menu-item',
    'nav-menu-tab',
    'nav-notifications-button',
    'nav-profile-button',
    'NewLabel ',
    'PlaceCard',
    'progress-bar',
    'skeleton-animation',
    'tooltip-dark-bold',
    'tooltip-light-regular'
  ]
  let context: ResolveContext
  let sets: FigmaSet[]
  let results: Map<string, { byName: Result; byId: Result }>

  const all = async (entries: object[]) => {
    const batch = await resolveBatch(context, entries)
    if (!('results' in batch)) throw new Error(batch.errors[0]!.message)
    return batch.results.map((entry) => entry.result as Result)
  }

  beforeAll(async () => {
    const runtime = await createRuntime({
      cwd: path.resolve(import.meta.dirname, '../..'),
      env: {},
      mappingOnly: true
    })
    context = await runtime.resolveContext()
    sets = await loadMappingManifest(manifestPath(context.mappingRoot!))
    const variants = sets.flatMap((set) =>
      set.variants.map((variant) => ({ set, variantProperties: variant.props }))
    )
    const byName = await all(
      variants.map(({ set, variantProperties }) => ({ name: set.name, variantProperties }))
    )
    const byId = await all(
      variants.map(({ set, variantProperties }) => ({ nodeId: set.setId, variantProperties }))
    )
    results = new Map(
      variants.map(({ set, variantProperties }, index) => [
        `${set.name} ${JSON.stringify(variantProperties)}`,
        { byName: byName[index]!, byId: byId[index]! }
      ])
    )
  })

  it('should answer every tracked variant by name as by node id', () => {
    const different = [...results]
      .filter(
        ([, { byName, byId }]) => JSON.stringify(answer(byName)) !== JSON.stringify(answer(byId))
      )
      .map(([variant]) => variant)

    expect(results.size).toBe(sets.reduce((total, set) => total + set.variants.length, 0))
    expect(results.size).toBeGreaterThan(0)
    expect(different).toEqual([])
  })

  it.each(NAMED_BY_MANIFEST)('should resolve %j by name through the manifest', (name) => {
    const own = [...results].filter(([variant]) => variant.startsWith(`${name} {`))
    const resolved = own.filter(([, { byName }]) => byName.ok)

    expect(resolved.length).toBeGreaterThan(0)
    for (const [, { byName }] of resolved)
      expect(warning(byName, 'identity-name-match')?.details?.matchedBy).toBe('manifest')
  })

  it.each(NAMED_BY_MANIFEST)('should refuse %j with a property the design lacks', async (name) => {
    const { variants } = sets.find((set) => set.name === name)!
    const [result] = await all([
      { name, variantProperties: { ...variants[0]!.props, 'not-a-property': 'x' } }
    ])

    expect(answer(result!)).toEqual({ errors: ['identity-uncertain'] })
  })

  // The design's value on the left is a prop on the right: a mapping that stops reading it drops the prop silently.
  it.each<[string, Props, string]>([
    [
      'input-semi-transparent',
      { type: 'password-hidden', state: 'default' },
      'type="password" allowPasswordReveal'
    ],
    ['jump-in-button', { viewport: 'mobile', state: 'default' }, 'viewport="responsive"'],
    ['nav-bar', { theme: 'light' }, 'theme="light"'],
    ['nav-menu-tab', { tab: 'shop' }, 'label={label} hasMenu'],
    ['nav-notifications-button', { state: 'open' }, 'state="open"'],
    ['nav-notifications-button', { state: 'closed' }, 'state="closed"'],
    ['PlaceCard', { product: 'explorer', state: 'default' }, 'product="explorer"'],
    ['PlaceCard', { access: 'private', state: 'default' }, 'access="private"'],
    ['PlaceCard', { access: 'no-access', state: 'default' }, 'access="no-access"'],
    ['PlaceCard', { access: 'password', state: 'default' }, 'access="password"'],
    ['PlaceCard', { state: 'loading' }, ' loading'],
    ['progress-bar', { size: 'sm', label: 'none' }, 'size="sm"'],
    ['skeleton-animation', { tone: 'Neutral' }, 'tone="neutral"'],
    ['segmented-switch-icon', { state: 'disabled' }, ' disabled'],
    ['segmented-switch-text', { state: 'disabled' }, ' disabled']
  ])('should draw %s with %j as %s', (name, wanted, prop) => {
    const matching = sets
      .find((set) => set.name === name)!
      .variants.filter(({ props }) =>
        Object.entries(wanted).every(([property, value]) => props[property] === value)
      )
      .map(({ props }) => answer(results.get(`${name} ${JSON.stringify(props)}`)!.byName))

    expect(matching.length).toBeGreaterThan(0)
    for (const drawn of matching) expect(drawn.usage).toContain(prop)
  })

  // What the components cannot draw. A gap that closes leaves this list together with its new prop.
  it.each<[string, string[]]>([
    ['age-rating-tag', ['label', 'viewport']],
    ['credits-balance', ['state']],
    ['jump-in-button', ['type']],
    ['modal-illustration', ['illustration']],
    ['nav-menu-tab', ['size']],
    ['nav-profile-button', ['state', 'variant']],
    ['PlaceCard', ['layout', 'size']],
    ['progress-bar', ['outline']]
  ])('should report what %s cannot draw: %j', (name, gaps) => {
    const resolved = [...results].filter(
      ([variant, { byName }]) => variant.startsWith(`${name} {`) && byName.ok
    )

    expect(resolved.length).toBeGreaterThan(0)
    for (const [, { byName }] of resolved)
      expect(
        byName.warnings
          .filter((w) => w.code === 'unmapped-figma-property')
          .map((w) => w.details?.property)
          .sort()
      ).toEqual(gaps)
  })

  // A name the mapping declares goes around the manifest, so the mapping itself has to refuse the value.
  it('should refuse a declared name for each property given a value the design lacks', async () => {
    const source = await loadSource(context)
    if ('error' in source) throw new Error(source.error.message)
    const entries = sets
      .filter((set) => NAMED_BY_MANIFEST.includes(set.name))
      .flatMap((set) => {
        const mapping = source.mappings.find((item) => item.figma?.nodeId === set.setId)!
        const { props } = set.variants[0]!
        const names = [mapping.header.component!, mapping.id!]
        return names.flatMap((name) =>
          Object.keys(props).flatMap((wrong) => [
            { name, variantProperties: { ...props, [wrong]: 'not-a-value' } },
            ...Object.keys(props)
              .filter((right) => right !== wrong)
              .map((right) => ({
                name,
                variantProperties: { [right]: props[right], [wrong]: 'not-a-value' }
              }))
          ])
        )
      })
    const accepted = (await all(entries)).flatMap((result, index) =>
      result.ok ? [entries[index]] : []
    )

    expect(entries.length).toBeGreaterThan(NAMED_BY_MANIFEST.length)
    expect(accepted).toEqual([])
  })

  it('should keep the label of a nav-menu-tab whose tab is not given', async () => {
    const [result] = await all([{ name: 'nav-menu-tab', variantProperties: { state: 'hover' } }])

    expect(answer(result!).usage).toBe('<NavMenuTab href={href} label={label} />')
    expect(warning(result!, 'figma-identity-unverified')?.details?.notGiven).toEqual(['tab'])
  })

  it.each<[string, Props, string]>([
    ['segmented-switch-icon', { state: 'disabled' }, 'selected'],
    ['segmented-switch-icon', { size: 'md', viewport: 'mobile' }, 'selected'],
    ['segmented-switch-text', { state: 'disabled' }, 'selected'],
    ['progress-bar', { size: 'sm' }, 'status'],
    ['progress-bar', { size: 'sm', label: 'end' }, 'status'],
    ['NavBar', { theme: 'light' }, 'signed-in']
  ])('should ask %s with only %j for %s', async (name, variantProperties, missing) => {
    const [result] = await all([{ name, variantProperties }])

    expect(result!.ok ? [] : result!.errors).toMatchObject([
      { code: 'identity-uncertain', details: { reason: 'name-unconfirmed', reads: [missing] } }
    ])
  })

  it.each<[string, Props, string]>([
    ['button-download', { viewport: 'mobile' }, '<ButtonDownload label="label" href={href} />'],
    [
      'jump-in-cta',
      { viewport: 'mobile' },
      '<JumpInCTA viewport="responsive" label="label" href={href} />'
    ],
    [
      'segmented-switch-text',
      { selected: 'second' },
      '<SegmentedSwitchText aria-label={label} options={options} value={options[1].value} onChange={onChange} />'
    ]
  ])('should leave out of %s with only %j what was not given', async (name, props, usage) => {
    const [result] = await all([{ name, variantProperties: props }])

    expect(answer(result!).usage).toBe(usage)
  })

  it('should report that show-icons of segmented-switch-icon is not read', async () => {
    const { props } = sets.find((set) => set.name === 'segmented-switch-icon')!.variants[0]!
    const [result] = await all([
      {
        name: 'segmented-switch-icon',
        variantProperties: props,
        booleanProperties: { 'show-icons#17857:172': 'false', 'show-labels#17857:215': 'true' }
      }
    ])

    expect(warning(result!, 'unmapped-figma-property')?.details?.property).toBe(
      'show-icons#17857:172'
    )
  })

  it('should refuse the add tile of PlaceCard', () => {
    const tiles = [...results].filter(([variant]) => /^PlaceCard .*"state":"add/.test(variant))

    expect(tiles.length).toBe(4)
    for (const [, { byName }] of tiles)
      expect(answer(byName)).toEqual({ errors: ['variant-unsupported'] })
  })

  it('should refuse a mapped set for each property given a value the design lacks', async () => {
    const entries = sets
      .filter((set) => NAMED_BY_MANIFEST.includes(set.name))
      .flatMap((set) =>
        Object.keys(set.variants[0]!.props).map((property) => ({
          name: set.name,
          variantProperties: { ...set.variants[0]!.props, [property]: 'not-a-value' }
        }))
      )
    const accepted = (await all(entries)).flatMap((result, index) =>
      result.ok ? [entries[index]] : []
    )

    expect(entries.length).toBeGreaterThan(NAMED_BY_MANIFEST.length)
    expect(accepted).toEqual([])
  })
})
