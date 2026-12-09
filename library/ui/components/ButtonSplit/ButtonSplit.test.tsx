import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ButtonSplit } from './ButtonSplit'

const items = (run = vi.fn()) => [
  { label: 'Save as draft', onClick: run },
  { label: 'Archive', disabled: true }
]

describe('ButtonSplit', () => {
  it('runs the main action from the main button without opening the menu', () => {
    const onClick = vi.fn()
    render(<ButtonSplit label="Publish" onClick={onClick} menuLabel="More publish options" items={items()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('names the menu button and reports its popup and state', () => {
    render(<ButtonSplit label="Publish" menuLabel="More publish options" items={items()} />)
    const menu = screen.getByRole('button', { name: 'More publish options' })
    expect(menu).toHaveAttribute('aria-haspopup', 'menu')
    expect(menu).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(menu)
    expect(menu).toHaveAttribute('aria-expanded', 'true')
    expect(menu).toHaveAttribute('data-open', 'true')
    expect(screen.getByRole('menu', { name: 'More publish options' })).toBeInTheDocument()
  })

  it('closes the menu before running an entry, and gives the focus back to the menu button', () => {
    const order: string[] = []
    const run = vi.fn(() => order.push('run'))
    const onMenuClosed = vi.fn(() => order.push('closed'))
    render(<ButtonSplit label="Publish" menuLabel="More" items={items(run)} onMenuClosed={onMenuClosed} />)
    const menu = screen.getByRole('button', { name: 'More' })
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    const entry = screen.getByRole('menuitem', { name: 'Save as draft' })
    expect(entry).toHaveFocus()
    fireEvent.click(entry)
    expect(run).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['closed', 'run'])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(menu).toHaveFocus()
  })

  it('closes the menu before running an entry of a submenu', () => {
    const order: string[] = []
    const run = vi.fn(() => order.push('run'))
    const onMenuClosed = vi.fn(() => order.push('closed'))
    render(
      <ButtonSplit
        label="Publish"
        menuLabel="More"
        items={[{ kind: 'submenu', label: 'Export', items: [{ label: 'PDF', onClick: run }] }]}
        onMenuClosed={onMenuClosed}
      />
    )
    const menu = screen.getByRole('button', { name: 'More' })
    fireEvent.click(menu)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'PDF' }))
    expect(order).toEqual(['closed', 'run'])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(menu).toHaveFocus()
  })

  it('closes the menu for a chosen option but keeps it open for a toggle', () => {
    const choose = vi.fn()
    const toggle = vi.fn()
    render(
      <ButtonSplit
        label="Publish"
        menuLabel="More"
        items={[
          { kind: 'toggle', label: 'Notify followers', checked: false, onChange: toggle },
          { kind: 'option', label: 'Public', checked: false, onClick: choose }
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Notify followers' }))
    expect(toggle).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Public' }))
    expect(choose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on Escape and returns the focus to the menu button', () => {
    render(<ButtonSplit label="Publish" menuLabel="More" items={items()} />)
    const menu = screen.getByRole('button', { name: 'More' })
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Save as draft' }), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(menu).toHaveAttribute('aria-expanded', 'false')
    expect(menu).toHaveFocus()
  })

  it('disables both parts and runs nothing while disabled', () => {
    const onClick = vi.fn()
    render(<ButtonSplit label="Publish" onClick={onClick} menuLabel="More" items={items()} disabled />)
    const main = screen.getByRole('button', { name: 'Publish' })
    const menu = screen.getByRole('button', { name: 'More' })
    expect(main).toBeDisabled()
    expect(menu).toBeDisabled()
    fireEvent.click(main)
    fireEvent.click(menu)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(onClick).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('disables only the menu button when it has no entries, or none enabled', () => {
    const { rerender } = render(<ButtonSplit label="Publish" menuLabel="More" items={[]} />)
    expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'More' })).toBeDisabled()
    rerender(
      <ButtonSplit label="Publish" menuLabel="More" items={[{ kind: 'separator' }, { label: 'Archive', disabled: true }]} />
    )
    expect(screen.getByRole('button', { name: 'More' })).toBeDisabled()
  })

  it('closes an open menu when the split turns disabled, or its entries go away', () => {
    const { rerender } = render(<ButtonSplit label="Publish" menuLabel="More" items={items()} />)
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    rerender(<ButtonSplit label="Publish" menuLabel="More" items={items()} disabled />)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'false')
    rerender(<ButtonSplit label="Publish" menuLabel="More" items={items()} />)
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    rerender(<ButtonSplit label="Publish" menuLabel="More" items={[]} />)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('forces the hover or pressed look on one part only', () => {
    render(<ButtonSplit label="Publish" menuLabel="More" items={items()} forceState={{ part: 'menu', state: 'pressed' }} />)
    expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('data-force-state', 'pressed')
    expect(screen.getByRole('button', { name: 'Publish' })).not.toHaveAttribute('data-force-state')
  })

  it('draws both parts in the same Button variant, size and viewport', () => {
    render(<ButtonSplit label="Publish" menuLabel="More" items={items()} variant="secondary" size="sm" viewport="mobile" />)
    for (const name of ['Publish', 'More']) {
      const button = screen.getByRole('button', { name })
      expect(button).toHaveAttribute('data-variant', 'secondary')
      expect(button).toHaveAttribute('data-size', 'sm')
      expect(button).toHaveAttribute('data-viewport', 'mobile')
    }
  })
})
