import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { IconButtonSplit } from './IconButtonSplit'

describe('IconButtonSplit', () => {
  it('is a group of two named buttons, each pressed on its own', () => {
    const undo = vi.fn()
    const redo = vi.fn()
    render(
      <IconButtonSplit
        aria-label="Outfit history"
        start={{ label: 'Undo', icon: <svg />, onClick: undo }}
        end={{ label: 'Redo', icon: <svg />, onClick: redo }}
      />
    )
    expect(screen.getByRole('group', { name: 'Outfit history' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(undo).toHaveBeenCalledOnce()
    expect(redo).not.toHaveBeenCalled()
  })

  it('turns off one part without the other', () => {
    const redo = vi.fn()
    render(<IconButtonSplit start={{ label: 'Undo', icon: <svg />, disabled: true }} end={{ label: 'Redo', icon: <svg />, onClick: redo }} />)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(redo).toHaveBeenCalledOnce()
  })
})
