import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { OptionMenu, type OptionSection } from './OptionMenu'

const sections = (onSort = vi.fn(), onView = vi.fn()): OptionSection[] => [
  {
    label: 'Sort by',
    options: [
      { id: 'newest', label: 'Newest' },
      { id: 'oldest', label: 'Oldest' }
    ],
    value: 'newest',
    onChange: onSort
  },
  { label: 'View', options: [{ id: 'all', label: 'All Items' }], value: 'none', onChange: onView }
]

/** The list beside its focused button in one holder, as a host opens it. */
const opened = (menu: React.ReactElement) =>
  render(
    <div>
      {/* the button that opened the list holds the focus */}
      <button type="button" autoFocus>
        Open
      </button>
      {menu}
    </div>
  )

describe('OptionMenu', () => {
  it('is a menu of radio options, with one check for each section that has a chosen option', () => {
    const view = render(<OptionMenu sections={sections()} onClose={() => {}} className="mine" />)
    const menu = screen.getByRole('menu')
    expect(menu).toHaveClass('mine')
    expect(screen.getByText('Sort by')).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: 'Newest' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Oldest' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitemradio', { name: 'All Items' })).toHaveAttribute('aria-checked', 'false')
    expect(view.container.querySelectorAll('svg')).toHaveLength(1)
    expect(screen.getByRole('menuitemradio', { name: 'Newest' }).querySelector('svg')).not.toBeNull()
  })

  it('draws a toggle section as boxes the caller turns on and off, without closing', () => {
    const onCompatible = vi.fn()
    const onClose = vi.fn()
    render(
      <OptionMenu
        sections={[
          { kind: 'toggle', label: 'View', options: [{ id: 'compatible', label: 'Compatible Only', checked: true, onChange: onCompatible }] }
        ]}
        onClose={onClose}
      />
    )
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(toggle.querySelector('svg')).not.toBeNull()
    fireEvent.click(toggle)
    expect(onCompatible).toHaveBeenCalledWith(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('draws a rule before every section but the first, and nothing for no sections', () => {
    const view = render(<OptionMenu sections={sections()} onClose={() => {}} />)
    expect(view.container.querySelectorAll('span[aria-hidden="true"]:empty')).toHaveLength(1)
    view.rerender(<OptionMenu sections={[]} onClose={() => {}} />)
    expect(screen.getByRole('menu')).toBeEmptyDOMElement()
  })

  it("reports the option pressed to its own section and leaves closing to the caller", () => {
    const onSort = vi.fn()
    const onView = vi.fn()
    const onClose = vi.fn()
    render(<OptionMenu sections={sections(onSort, onView)} onClose={onClose} />)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Oldest' }))
    expect(onSort).toHaveBeenCalledWith('oldest')
    expect(onView).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("draws the caller's mark in place of the check", () => {
    const view = render(<OptionMenu sections={sections()} onClose={() => {}} check={<i data-testid="mark" />} />)
    expect(screen.getByTestId('mark').parentElement).toHaveAttribute('aria-hidden', 'true')
    expect(view.container.querySelector('svg')).toBeNull()
  })

  it('closes on a press outside its holder, and not on a press inside the list or beside it in the holder', () => {
    const onClose = vi.fn()
    render(
      <>
        <div>
          <button type="button">toggle</button>
          <OptionMenu sections={sections()} onClose={onClose} />
        </div>
        <p>outside</p>
      </>
    )
    fireEvent.mouseDown(screen.getByRole('menuitemradio', { name: 'Newest' }))
    fireEvent.mouseDown(screen.getByRole('button', { name: 'toggle' }))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.mouseDown(screen.getByText('outside'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("hands the host a closer as it mounts and runs the host's cleanup as it leaves", () => {
    const off = vi.fn()
    let closer: (() => void) | undefined
    const whileOpen = vi.fn((close: () => void) => {
      closer = close
      return off
    })
    const onClose = vi.fn()
    const view = render(<OptionMenu sections={sections()} onClose={onClose} whileOpen={whileOpen} />)
    expect(whileOpen).toHaveBeenCalledTimes(1)
    act(() => closer?.())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(off).not.toHaveBeenCalled()
    view.unmount()
    expect(off).toHaveBeenCalledTimes(1)
  })

  it('stops hearing presses once it leaves', () => {
    const onClose = vi.fn()
    const view = render(<OptionMenu sections={sections()} onClose={onClose} />)
    view.unmount()
    fireEvent.mouseDown(document.body)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('takes the focus as it opens when asked, on the chosen option, and moves it with the arrows, Home and End', () => {
    opened(<OptionMenu sections={sections()} onClose={() => {}} focusOnOpen />)
    const newest = screen.getByRole('menuitemradio', { name: 'Newest' })
    const oldest = screen.getByRole('menuitemradio', { name: 'Oldest' })
    const all = screen.getByRole('menuitemradio', { name: 'All Items' })
    expect(newest).toHaveFocus()
    fireEvent.keyDown(newest, { key: 'ArrowDown' })
    expect(oldest).toHaveFocus()
    fireEvent.keyDown(oldest, { key: 'End' })
    expect(all).toHaveFocus()
    fireEvent.keyDown(all, { key: 'ArrowDown' })
    expect(newest).toHaveFocus()
    fireEvent.keyDown(newest, { key: 'ArrowUp' })
    expect(all).toHaveFocus()
    fireEvent.keyDown(all, { key: 'Home' })
    expect(newest).toHaveFocus()
  })

  it('opens from the keyboard, toggles with Enter, leaves Escape to the host and gives the focus back to its button', () => {
    function Holder() {
      const [open, setOpen] = useState(false)
      const [on, setOn] = useState(true)
      return (
        <div>
          <button type="button" aria-haspopup="menu" onClick={() => setOpen((o) => !o)}>
            Filter
          </button>
          {open && (
            <OptionMenu
              sections={[{ kind: 'toggle', label: 'View', options: [{ id: 'c', label: 'Compatible Only', checked: on, onChange: setOn }] }]}
              onClose={() => setOpen(false)}
              focusOnOpen
            />
          )}
        </div>
      )
    }
    render(<Holder />)
    const button = screen.getByRole('button', { name: 'Filter' })
    button.focus()
    fireEvent.click(button)
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(toggle).toHaveFocus()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle).toHaveFocus()
    fireEvent.keyDown(toggle, { key: 'Escape' })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(button)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('gives the focus back when the host closes it, as a Cancel does', () => {
    let closer: (() => void) | undefined
    function Holder() {
      const [open, setOpen] = useState(true)
      return (
        <div>
          {/* the button that opened the list holds the focus */}
          <button type="button" autoFocus>
            Open
          </button>
          {open && <OptionMenu sections={sections()} onClose={() => setOpen(false)} whileOpen={(close) => ((closer = close), () => {})} focusOnOpen />}
        </div>
      )
    }
    render(<Holder />)
    expect(screen.getByRole('menuitemradio', { name: 'Newest' })).toHaveFocus()
    act(() => closer?.())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
  })

  it('keeps a disabled toggle reachable, with its note read, and does not change it', () => {
    const onChange = vi.fn()
    opened(
      <OptionMenu
        sections={[
          {
            kind: 'toggle',
            label: 'View',
            options: [{ id: 'c', label: 'Compatible Only', checked: false, disabled: true, note: 'Search 3 or more characters', onChange }]
          }
        ]}
        onClose={() => {}}
        focusOnOpen
      />
    )
    const toggle = screen.getByRole('menuitemcheckbox', { name: 'Compatible Only' })
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).toHaveAccessibleDescription('Search 3 or more characters')
    fireEvent.click(toggle)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('leaves the focus where it is when it mounts away from its holder', () => {
    const elsewhere = document.createElement('a')
    elsewhere.href = '#elsewhere'
    document.body.append(elsewhere)
    elsewhere.focus()
    const view = render(<OptionMenu sections={sections()} onClose={() => {}} />)
    expect(elsewhere).toHaveFocus()
    view.unmount()
    expect(elsewhere).toHaveFocus()
    elsewhere.remove()
  })

  it('leaves the focus on its button when not asked to take it, as after a pointer open', () => {
    opened(<OptionMenu sections={sections()} onClose={() => {}} />)
    expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus()
  })

  it('keeps the keys it moves the focus with from the page under it, on press and release', () => {
    opened(<OptionMenu sections={sections()} onClose={() => {}} focusOnOpen />)
    const heard = vi.fn()
    document.addEventListener('keydown', heard)
    document.addEventListener('keyup', heard)
    try {
      const newest = screen.getByRole('menuitemradio', { name: 'Newest' })
      for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
        fireEvent.keyDown(document.activeElement ?? newest, { key })
        fireEvent.keyUp(document.activeElement ?? newest, { key })
      }
      expect(heard).not.toHaveBeenCalled()
      fireEvent.keyDown(document.activeElement ?? newest, { key: 'a' })
      expect(heard).toHaveBeenCalledOnce()
    } finally {
      document.removeEventListener('keydown', heard)
      document.removeEventListener('keyup', heard)
    }
  })

  it('closes on Tab, letting the browser move the focus on', () => {
    const onClose = vi.fn()
    opened(<OptionMenu sections={sections()} onClose={onClose} focusOnOpen />)
    const moved = fireEvent.keyDown(screen.getByRole('menuitemradio', { name: 'Newest' }), { key: 'Tab' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(moved).toBe(true)
  })

  it('keeps no focus on an option pressed with the pointer, and keeps it on one pressed from the keyboard', () => {
    const onSort = vi.fn()
    opened(<OptionMenu sections={sections(onSort)} onClose={() => {}} focusOnOpen />)
    const oldest = screen.getByRole('menuitemradio', { name: 'Oldest' })
    oldest.focus()
    fireEvent.click(oldest, { detail: 1 })
    expect(onSort).toHaveBeenCalledWith('oldest')
    expect(oldest).not.toHaveFocus()
    oldest.focus()
    fireEvent.click(oldest, { detail: 0 })
    expect(oldest).toHaveFocus()
  })
})
