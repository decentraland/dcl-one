import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Component } from '../../scripts/protocol-buffer-generation/generateComponent'
import { generateIndex } from '../../scripts/protocol-buffer-generation/generateIndex'

const NOTE = 'Supported only by one client.'
const COMPONENTS: Component[] = [
  { componentId: 1, componentPascalName: 'Open', componentFile: 'open' },
  { componentId: 2, componentPascalName: 'Noted', componentFile: 'noted', alpha: true, note: NOTE },
  { componentId: 3, componentPascalName: 'Plain', componentFile: 'plain', alpha: true }
]

/** The doc comment each generated file gives the export of `name`. */
function docsOf(name: string): string[] {
  const generatedPath = mkdtempSync(join(tmpdir(), 'generate-index-'))
  try {
    for (const folder of ['pb/decentraland/sdk/components/common', 'pb/decentraland/common']) {
      mkdirSync(join(generatedPath, folder), { recursive: true })
    }
    generateIndex({ components: COMPONENTS, generatedPath })
    return ['index.gen.ts', 'global.gen.ts'].map((file) => {
      const text = readFileSync(join(generatedPath, file), 'utf8')
      const doc = new RegExp(`^(/\\*\\*.*\\*/) export const ${name}:`, 'm').exec(text)
      return doc ? doc[1] : `no export of ${name} in ${file}`
    })
  } finally {
    rmSync(generatedPath, { recursive: true, force: true })
  }
}

describe('the doc comment of a generated component', () => {
  it('is the public tag for a component that is not alpha', () => {
    expect(docsOf('Open')).toEqual(['/** @public */', '/** @public */'])
  })

  it("states an alpha component's own note before the tag", () => {
    expect(docsOf('Noted')).toEqual([`/** ${NOTE} @alpha */`, `/** ${NOTE} @alpha */`])
  })

  it('is the alpha tag alone for an alpha component without a note', () => {
    expect(docsOf('Plain')).toEqual(['/** @alpha */', '/** @alpha */'])
  })
})
