import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'postcss'
import { describe, expect, it } from 'vitest'

const css = parse(
  readFileSync(join(process.cwd(), 'apps/sites/profile/collectibles.module.css'), 'utf8')
)

function declarations(selector: string, media?: string) {
  const values: Record<string, string> = {}
  css.walkRules(selector, (rule) => {
    const parent = rule.parent
    if ((parent?.type === 'atrule' ? parent.params : undefined) !== media) return
    rule.walkDecls((decl) => {
      values[decl.prop] = decl.value
    })
  })
  return values
}

describe('profile collectible layouts', () => {
  it('caps My Assets and Creations at six tracks without capping equipped items', () => {
    const desktop = '(min-width: 1024px)'
    expect(declarations('.grid', desktop)['grid-template-columns']).toBe(
      'repeat(auto-fill, minmax(220px, 1fr))'
    )
    const tracks = declarations(".panel[role='tabpanel'] > .grid", desktop)['grid-template-columns']
    expect(tracks?.replace(/\s/g, '')).toBe(
      'repeat(auto-fill,minmax(max(220px,calc((100%-5*var(--dcl-space-16))/6)),1fr))'
    )
  })

  it('puts View all on a separate phone row closer to the cards', () => {
    const phone = '(max-width: 767px)'
    expect(declarations('[data-creations] .header', phone)).toMatchObject({
      'flex-direction': 'column',
      'row-gap': 'var(--dcl-space-16)'
    })
    expect(declarations('[data-creations] .aside', phone)).toMatchObject({
      'align-self': 'flex-end',
      'margin-bottom': '0'
    })
    expect(declarations('.status,\n.count').margin).toBe('0 0 var(--dcl-space-16)')
    expect(declarations('[data-creations] .status', phone)['margin-bottom']).toBeUndefined()
    expect(declarations('[data-creations] .status:has(+ .grid)', phone)['margin-bottom']).toBe(
      'var(--dcl-space-8)'
    )
  })

  it('uses the two 8px photo insets for spacing and aligns the outer edges at every width', () => {
    expect(declarations('.photos .skeletonCell').padding).toBe('var(--dcl-space-8)')
    expect(declarations('.photos').gap).toBe('0')
    expect(declarations('.photos')['margin-inline']).toBe('calc(-1 * var(--dcl-space-8))')
  })
})
