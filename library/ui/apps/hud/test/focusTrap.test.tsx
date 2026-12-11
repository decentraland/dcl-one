import { useRef } from 'react'
import { describe, it, expect } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useFocusTrap } from '../lib/useFocusTrap'

function Trap({ marked, active = true }: { marked: boolean; active?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useFocusTrap(ref, active)
  return (
    <div ref={ref} tabIndex={-1} aria-label="Trap">
      <button type="button">First</button>
      <input aria-label="Field" data-autofocus={marked || undefined} />
    </div>
  )
}

describe('useFocusTrap', () => {
  it('focuses the control marked data-autofocus on activate', () => {
    render(<Trap marked />)
    expect(screen.getByLabelText('Field')).toHaveFocus()
  })

  it('focuses the element itself when nothing is marked', () => {
    render(<Trap marked={false} />)
    expect(screen.getByLabelText('Trap')).toHaveFocus()
  })

  it.each([false, true])('recovers focus from the document body on Tab, backwards = %s', (shiftKey) => {
    render(<Trap marked />)
    screen.getByLabelText('Field').blur()
    expect(document.body).toHaveFocus()
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey })
    expect(shiftKey ? screen.getByLabelText('Field') : screen.getByRole('button', { name: 'First' })).toHaveFocus()
  })

  it('hands focus back to the opener on deactivate', () => {
    render(<button type="button">Opener</button>)
    screen.getByRole('button', { name: 'Opener' }).focus()
    const { rerender } = render(<Trap marked />)
    rerender(<Trap marked active={false} />)
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus()
  })
})
