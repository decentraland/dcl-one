import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { CollectiblesItem, CollectiblesPanel, NameRow } from './collectibles'
import { NameActions } from './ProfileAssetCard'

// Vitest runs from library/ui (its config's root), where jsdom gives no file URL for this module.
const css = readFileSync(join(process.cwd(), 'apps/sites/profile/collectibles.module.css'), 'utf8')

/** The declarations of the first rule for `selector` at the given indent (0 at top level, 2 inside a media query). */
function rule(selector: string, scope = css, indent = ''): string {
  const match = new RegExp(`\\n${indent}${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(scope)
  if (!match) throw new Error(`no ${selector} rule`)
  return match[1]
}

/** The bodies of every `@media (min-width: …)` block for `width`, joined: the file has more than one. */
function media(width: string): string {
  const opener = `@media (min-width: ${width}) {`
  const blocks = css.split(opener).slice(1)
  if (blocks.length === 0) throw new Error(`no ${width} media query`)
  return blocks.map((block) => block.slice(0, block.indexOf('\n}\n'))).join('\n')
}

const NAMES = ['al', 'decentraland-name-that-is-long-enough-to-need-an-ellipsis']
const NO_NAVIGATION = () => () => undefined

describe('a NAME row in My Assets', () => {
  it('fills its list item, which lays its child out in a row, so every row spans the list', () => {
    // The rows list is a column whose items stretch to its width; only a shrinking alignment would break that.
    expect(rule('.rows')).toMatch(/display: flex;/)
    expect(rule('.rows')).toMatch(/flex-direction: column;/)
    expect(rule('.rows')).not.toMatch(/align-items:\s*(?!stretch|normal)/)
    expect(rule('.item')).toMatch(/display: flex;/)
    // In a column item the row's flex would grow its height, not its width.
    expect(rule('.item')).not.toMatch(/flex-direction:\s*column/)
    expect(rule('.name')).toMatch(/flex: 1 1 auto;/)
    // Without it a long NAME would widen the row past the list instead of wrapping.
    expect(rule('.name')).toMatch(/min-width: 0;/)
    // The tablet rule turns the row horizontal but must not take back its fill.
    expect(rule('.name', media('768px'), '  ')).not.toMatch(
      /(^|\s)(flex|flex-grow|width|max-width):/
    )
  })

  it('keeps the tile and NAME on one line, cut with an ellipsis, and grows that line beside the actions from 768px', () => {
    expect(rule('.nameInfo')).toMatch(/display: flex;/)
    expect(rule('.nameInfo')).toMatch(/min-width: 0;/)
    expect(rule('.nameLabel')).toMatch(/min-width: 0;/)
    expect(rule('.nameLabel')).toMatch(/overflow: hidden;/)
    expect(rule('.nameLabel')).toMatch(/text-overflow: ellipsis;/)
    expect(rule('.nameLabel')).toMatch(/white-space: nowrap;/)
    const tablet = media('768px')
    expect(rule('.name', tablet, '  ')).toMatch(/flex-direction: row;/)
    expect(rule('.nameInfo', tablet, '  ')).toMatch(/flex: 1 1 auto;/)
    expect(rule('.nameActions', tablet, '  ')).toMatch(/flex-shrink: 0;/)
  })

  // The rules above only fill the list item if each row is that item's only flex child.
  it('renders each NAME, short or long, as the only child of its item in the rows list, before its View and Transfer actions', () => {
    // Composed as the Assets screen lists NAMEs: the panel's rows layout, one item per NAME, the library's actions.
    render(
      <CollectiblesPanel
        state={{
          kind: 'list',
          count: `${NAMES.length} assets`,
          layout: 'rows',
          children: NAMES.map((name) => (
            <CollectiblesItem key={name}>
              <NameRow
                name={name}
                actions={
                  <NameActions name={name} view={`/names/${name}`} navigate={NO_NAVIGATION} />
                }
              />
            </CollectiblesItem>
          ))
        }}
      />
    )
    expect(screen.getByRole('list')).toHaveClass('rows')
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(NAMES.length)
    items.forEach((item, index) => {
      const name = NAMES[index]
      expect(item).toHaveClass('item')
      expect(item.children).toHaveLength(1)
      const row = item.firstElementChild as HTMLElement
      expect(row).toHaveClass('name')
      expect(row.children).toHaveLength(2)
      const [info, actions] = Array.from(row.children) as HTMLElement[]
      expect(info).toHaveClass('nameInfo')
      expect(within(info).getByText(name)).toHaveClass('nameLabel')
      expect(actions).toHaveClass('nameActions')
      expect(within(actions).getByRole('link', { name: `View ${name}` })).toBeInTheDocument()
      expect(within(actions).getByRole('link', { name: `Transfer ${name}` })).toBeInTheDocument()
    })
  })
})
