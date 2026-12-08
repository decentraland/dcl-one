import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import styles from '../../features/backpack/BackpackPage.module.css'
import { fakeProfileState, fakeSession } from '../harness'

describe('Backpack preview hole', () => {
  const page = (previewReady?: boolean, modal = false): HTMLElement => {
    const s = fakeSession()
    const { container } = render(
      <BackpackPage backpack={{ ...s.backpack, open: true }} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} modal={modal} {...(previewReady != null ? { previewReady } : {})} />
    )
    return container.querySelector(`.${styles.backdrop}`)!
  }

  it('keeps the backdrop whole until the preview is ready', () => {
    expect(page(false)).toHaveClass(styles.backdropShut)
  })

  it('opens the backdrop onto the preview once it is ready', () => {
    expect(page(true)).not.toHaveClass(styles.backdropShut)
  })

  it('keeps the backdrop whole over the lobby too', () => {
    const css = readFileSync(join(__dirname, '../../features/backpack/BackpackPage.module.css'), 'utf8')
    const shut = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].find(([, selector]) => selector.includes('backdropShut'))
    expect(shut).toBeDefined()
    const selectors = shut![1].split(',').map((sel) => sel.trim())
    expect(selectors).toContain('.inModal .backdrop.backdropShut')
    expect(shut![2]).toMatch(/\bmask:\s*none\b/)
  })

  it('is open when the host says nothing of readiness', () => {
    expect(page()).not.toHaveClass(styles.backdropShut)
  })
})
