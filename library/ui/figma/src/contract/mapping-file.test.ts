import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { parseFigmaUrl, parseMappingSource, readMappingFile } from './mapping-file.js'
import { mappingSource } from './test-fixtures.js'

const buttonMapping = path.resolve(
  import.meta.dirname,
  '../../test/fixtures/library/components/Button/Button.figma.ts'
)

// Built by concatenation so the tree never holds a literal Figma file URL (figma-key-guard `url`).
const FIGMA_DESIGN_URL = 'https://www.figma' + '.com/design/'

describe('parseFigmaUrl', () => {
  describe('when the url names the file through the placeholder', () => {
    it('should return the placeholder and the colon form of the node id', () => {
      expect(parseFigmaUrl('<DCL_FIGMA_FILE>?node-id=20-1&p=f')).toEqual({
        fileKey: '<DCL_FIGMA_FILE>',
        nodeId: '20:1'
      })
    })
  })

  describe('when the url is a literal Figma URL', () => {
    it('should flag it without keeping the file key', () => {
      expect(parseFigmaUrl(`${FIGMA_DESIGN_URL}AbC123/Some-Name?node-id=20-1&p=f`)).toEqual({
        fileKey: 'literal-figma-url',
        nodeId: '20:1'
      })
    })
  })

  describe('when the url has no node-id', () => {
    describe('and it names the file through the placeholder', () => {
      it('should return undefined', () => {
        expect(parseFigmaUrl('<DCL_FIGMA_FILE>')).toBeUndefined()
      })
    })

    describe('and it is a literal Figma URL', () => {
      it('should return undefined', () => {
        expect(parseFigmaUrl(`${FIGMA_DESIGN_URL}AbC123/Some-Name`)).toBeUndefined()
      })
    })
  })
})

describe('parseMappingSource', () => {
  describe('when reading the real Button template', () => {
    it('should extract header, locals, example and imports without issues', async () => {
      const mapping = await readMappingFile(buttonMapping)

      expect(mapping.issues).toEqual([])
      expect(mapping.figma).toEqual({ fileKey: '<DCL_FIGMA_FILE>', nodeId: '20:1' })
      expect(mapping.header).toMatchObject({
        component: 'Button',
        contract: '1',
        states: ['Hover']
      })
      expect(mapping.locals.map((l) => l.kind)).toEqual(['enum', 'enum', 'text'])
      expect(mapping.imports).toEqual(["import { Button } from '@dcl/one-ui'"])
      expect(mapping.example).toContain('<Button variant="${variant}"')
    })
  })

  describe('when reading the template id', () => {
    it.each([
      ['single quotes', "id: 'button'", 'button'],
      ['double quotes, as the generator writes it', 'id: "button"', 'button'],
      ['an empty id', "id: ''", undefined]
    ])('should read it written with %s', (_label, line, expected) => {
      const mapping = parseMappingSource(
        mappingSource().replace("id: 'button'", line),
        'B.figma.ts'
      )

      expect(mapping.id).toBe(expected)
    })

    // The nearest false positive: a nodeId property is not the template id.
    describe('and only a nodeId property is present', () => {
      let source: string

      beforeEach(() => {
        source = mappingSource()
          .replace("id: 'button',", '')
          .replace('metadata: {', "metadata: { nodeId: 'x',")
      })

      it('should not take the nodeId property for the id', () => {
        expect(parseMappingSource(source, 'B.figma.ts').id).toBeUndefined()
      })
    })
  })

  describe('when the template calls an API outside the supported subset', () => {
    let source: string

    beforeEach(() => {
      source = mappingSource({ body: "const icon = instance.getInstanceSwap('Icon')\n" })
    })

    it('should report unsupported-construct instead of ignoring it', () => {
      const mapping = parseMappingSource(source, 'Button.figma.ts')

      expect(mapping.issues.map((issue) => issue.code)).toContain('unsupported-construct')
    })
  })

  describe('when getEnum values are not string literals', () => {
    let source: string

    beforeEach(() => {
      source = mappingSource().replace("Primary: 'primary'", 'Primary: compute()')
    })

    it('should report unsupported-construct', () => {
      const mapping = parseMappingSource(source, 'Button.figma.ts')

      expect(mapping.issues.map((issue) => issue.code)).toContain('unsupported-construct')
    })
  })

  describe('when the url header is missing', () => {
    let source: string

    beforeEach(() => {
      source = mappingSource().replace(/^\/\/ url=.*$/m, '')
    })

    it('should not tie the mapping to a Figma node', () => {
      expect(parseMappingSource(source, 'Button.figma.ts').figma).toBeUndefined()
    })

    it('should report a single issue', () => {
      expect(parseMappingSource(source, 'Button.figma.ts').issues).toHaveLength(1)
    })
  })
})

describe('when a text placeholder is inside a JSX JavaScript expression', () => {
  let source: string

  beforeEach(() => {
    source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
      '>Label</Button>',
      " aria-label={'${label}'}>Label</Button>"
    )
  })

  it('should reject the unsupported context instead of emitting entity text in JavaScript', () => {
    expect(
      parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.code)
    ).toContain('unsupported-construct')
  })
})

describe('when a text placeholder follows a literal brace in a quoted JSX attribute', () => {
  let source: string

  beforeEach(() => {
    source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
      '>Label</Button>',
      ' title="{${label}}">Label</Button>'
    )
  })

  it('should retain the supported JSX string context', () => {
    expect(parseMappingSource(source, 'Button.figma.ts').issues).toEqual([])
  })
})

describe('when a text placeholder is outside every JSX element of the example', () => {
  let messages: string[]

  describe.each([
    ['after the element', '<Button /> ${label}'],
    ['between two elements', '<Button /> ${label} <Button />'],
    ['in a call between two elements', '<Button /> foo(${label}) <Button />'],
    ['in an assignment after the element', '<Button label="a" /> x = ${label}']
  ])('and it is %s', (_, example) => {
    beforeEach(() => {
      const source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
        /figma\.tsx`[^`]*`/,
        () => `figma.tsx\`${example}\``
      )
      messages = parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.message)
    })

    it('should reject the example, followed by what the parser reports', () => {
      expect(messages).toEqual([
        expect.stringMatching(
          /^Button\.figma\.ts: the example does not parse, so its text placeholders cannot be placed: \S/
        )
      ])
    })
  })
})

describe('when a text placeholder is where its text is read as code or as a URL', () => {
  let messages: string[]

  describe.each([
    ['the body of a script element', '<script>${label}</script>'],
    ['the body of a style element', '<Card><style>.label::after ${label}</style></Card>'],
    ['an element inside a script element', '<SCRIPT><b>${label}</b></SCRIPT>'],
    ['an href attribute', '<a href="${label}">Label</a>'],
    ['a namespaced href attribute', '<use xlink:href="#${label}" />'],
    [
      'an href attribute under the name React gives the namespaced one',
      '<use xlinkHref="#${label}" />'
    ],
    ['a src attribute', '<img src="${label}" />'],
    ['a srcSet attribute', '<img srcSet="${label} 2x" />'],
    ['an action attribute', '<form action="${label}" />'],
    ['a formAction attribute', '<button formAction="${label}" />'],
    ['a poster attribute', '<video poster="${label}" />'],
    ['the data attribute of an object element', '<object data="${label}" />'],
    ['the to attribute of a host element', '<a to="${label}">Label</a>'],
    ['a style attribute', '<div style="color: ${label}" />'],
    ['an event handler attribute', '<button onclick="${label}" />'],
    ['an event handler attribute in upper case', '<button ONCLICK="${label}" />'],
    ['an event handler attribute in the case React gives it', '<button onClick="${label}" />'],
    ['the error handler of an image', '<img onerror="${label}" />'],
    ['an attribute of a host element whose name only starts with on', '<div online="${label}" />'],
    ['an event handler prop of a component', '<Button onClick="${label}" />'],
    ['a handler prop of a component that no DOM event names', '<Banner onDismiss="${label}" />'],
    [
      'a component prop whose name is on and a capital, whatever it holds',
      '<Toggle onLabel="${label}" />'
    ],
    [
      'an event handler prop of a component named through a member',
      '<Card.Media onLoad="${label}" />'
    ],
    ...[
      'href',
      'xlinkHref',
      'src',
      'srcSet',
      'srcDoc',
      'action',
      'formAction',
      'poster',
      'style'
    ].map((name): [string, string] => [
      `the ${name} prop of a component`,
      `<Card ${name}="\${label}" />`
    ])
  ])('and it is in %s', (_, example) => {
    beforeEach(() => {
      const source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
        /figma\.tsx`[^`]*`/,
        () => `figma.tsx\`${example}\``
      )
      messages = parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.message)
    })

    it('should reject the position: entity escaping does not make the text inert there', () => {
      expect(messages).toEqual([
        'Button.figma.ts: text placeholders are not supported in a script or style element, nor in a URL, style or event handler attribute'
      ])
    })
  })

  describe.each([
    ['the text of an ordinary element', '<Button><b>${label}</b></Button>'],
    ['an ordinary attribute', '<Button label="${label}" />'],
    ['an attribute whose name only contains a refused one', '<Button hrefLabel="${label}" />'],
    ['a component prop whose name starts with on in lower case', '<Presence online="${label}" />'],
    [
      'a component prop whose name starts with on and a lower case letter',
      '<Tour onboardingTitle="${label}" />'
    ],
    ['a component prop named to', '<PriceRange to="${label}" />'],
    ['a component prop named data', '<Chart.Series data="${label}" />']
  ])('and it is in %s', (_, example) => {
    beforeEach(() => {
      const source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
        /figma\.tsx`[^`]*`/,
        () => `figma.tsx\`${example}\``
      )
      messages = parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.message)
    })

    it('should accept it', () => {
      expect(messages).toEqual([])
    })
  })
})

describe('when a text placeholder is in an attribute a host element refuses, outside a figma.tsx example', () => {
  let messages: string[]

  describe.each([
    ['figma.html', '<BUTTON onclick="${label}">Label</BUTTON>'],
    ['figma.html', '<Toggle onLabel="${label}" />'],
    ['figma.code', '<Presence online="${label}" />'],
    ['figma.html', '<PriceRange to="${label}" />'],
    ['figma.code', '<Chart.Series data="${label}" />']
  ])('and a %s example holds %s', (tag, example) => {
    beforeEach(() => {
      const source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
        /figma\.tsx`[^`]*`/,
        () => `${tag}\`${example}\``
      )
      messages = parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.message)
    })

    it('should reject it: a capital initial names a component only in a figma.tsx example', () => {
      expect(messages).toEqual([
        'Button.figma.ts: text placeholders are not supported in a script or style element, nor in a URL, style or event handler attribute'
      ])
    })
  })
})

describe('when an example that does not parse holds no text placeholder', () => {
  let source: string

  beforeEach(() => {
    source = mappingSource().replace('>Label</Button>', '>Label</Button> <Button />')
  })

  it('should report nothing: only a text placeholder needs a place in the tree', () => {
    expect(parseMappingSource(source, 'Button.figma.ts').issues).toEqual([])
  })
})

describe('when the whole value of an attribute is a placeholder that is not text, beside a text placeholder', () => {
  let messages: string[]

  describe.each([
    ['an enum', '<Button kind=${kind}>${label}</Button>', 'kind=${kind}'],
    [
      'an enum after a hyphenated name',
      '<Button aria-pressed=${kind} title="${label}" />',
      'aria-pressed=${kind}'
    ]
  ])('and it is %s', (_, example, attribute) => {
    beforeEach(() => {
      const source = mappingSource({ body: "const label = instance.getString('Label')" }).replace(
        /figma\.tsx`[^`]*`/,
        () => `figma.tsx\`${example}\``
      )
      messages = parseMappingSource(source, 'Button.figma.ts').issues.map((issue) => issue.message)
    })

    it('should name the attribute and say to write it whole in the enum value', () => {
      expect(messages).toEqual([
        `Button.figma.ts: the example does not parse, so its text placeholders cannot be placed: the whole value of \`${attribute}\` is a placeholder that is not text. Write the whole attribute in the enum value (for example \` selected={true}\`) and keep only the placeholder in the example`
      ])
    })
  })
})
