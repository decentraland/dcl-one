import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SegmentedSwitchIcon, SegmentedSwitchText } from './SegmentedSwitch'

const density = [
  { value: 'x2', label: 'x2' },
  { value: 'x3', label: 'x3' }
] as const

function Density({ onChange = () => {}, initial = 'x2' }: { onChange?: (value: string) => void; initial?: string }) {
  const [value, setValue] = useState(initial)
  return (
    <SegmentedSwitchText
      aria-label="Grid density"
      options={density}
      value={value as 'x2' | 'x3'}
      onChange={next => {
        setValue(next)
        onChange(next)
      }}
    />
  )
}

describe('SegmentedSwitchText', () => {
  describe('when rendered', () => {
    it('should be a named radio group with the selected option checked and the only Tab stop', () => {
      render(<Density />)
      expect(screen.getByRole('radiogroup', { name: 'Grid density' })).toBeInTheDocument()
      const [first, second] = screen.getAllByRole('radio')
      expect(first).toHaveAccessibleName('x2')
      expect(first).toHaveAttribute('aria-checked', 'true')
      expect(first).toHaveAttribute('tabindex', '0')
      expect(second).toHaveAttribute('aria-checked', 'false')
      expect(second).toHaveAttribute('tabindex', '-1')
    })
  })

  describe('when the other option is clicked', () => {
    it('should select it and report its value', async () => {
      const onChange = vi.fn()
      render(<Density onChange={onChange} />)
      await userEvent.click(screen.getByRole('radio', { name: 'x3' }))
      expect(onChange).toHaveBeenCalledWith('x3')
      expect(screen.getByRole('radio', { name: 'x3' })).toHaveAttribute('aria-checked', 'true')
    })
  })

  describe('when the selected option is clicked again', () => {
    it('should not report a change', async () => {
      const onChange = vi.fn()
      render(<Density onChange={onChange} />)
      await userEvent.click(screen.getByRole('radio', { name: 'x2' }))
      expect(onChange).not.toHaveBeenCalled()
    })
  })

  describe('when arrow keys are pressed on the focused option', () => {
    it('should move the focus and the selection, wrapping at the ends', async () => {
      const onChange = vi.fn()
      render(<Density onChange={onChange} />)
      await userEvent.tab()
      expect(screen.getByRole('radio', { name: 'x2' })).toHaveFocus()
      await userEvent.keyboard('{ArrowRight}')
      expect(screen.getByRole('radio', { name: 'x3' })).toHaveFocus()
      expect(onChange).toHaveBeenLastCalledWith('x3')
      await userEvent.keyboard('{ArrowRight}')
      expect(screen.getByRole('radio', { name: 'x2' })).toHaveFocus()
      expect(onChange).toHaveBeenLastCalledWith('x2')
      await userEvent.keyboard('{ArrowUp}')
      expect(onChange).toHaveBeenLastCalledWith('x3')
      await userEvent.keyboard('{Home}')
      expect(onChange).toHaveBeenLastCalledWith('x2')
      await userEvent.keyboard('{End}')
      expect(onChange).toHaveBeenLastCalledWith('x3')
    })
  })

  describe('when Space is pressed on a focused, unchecked option', () => {
    it('should select it', async () => {
      const onChange = vi.fn()
      render(<Density onChange={onChange} />)
      screen.getByRole('radio', { name: 'x3' }).focus()
      await userEvent.keyboard(' ')
      expect(onChange).toHaveBeenCalledWith('x3')
    })
  })

  describe('when a key the group does not handle is pressed', () => {
    it('should leave the selection unchanged', async () => {
      const onChange = vi.fn()
      render(<Density onChange={onChange} />)
      await userEvent.tab()
      await userEvent.keyboard('a')
      expect(onChange).not.toHaveBeenCalled()
    })
  })

  describe('when disabled', () => {
    it('should mark the group and ignore clicks and keys', async () => {
      const onChange = vi.fn()
      render(<SegmentedSwitchText aria-label="Grid density" options={density} value="x2" onChange={onChange} disabled />)
      expect(screen.getByRole('radiogroup')).toHaveAttribute('aria-disabled', 'true')
      for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled()
      await userEvent.click(screen.getByRole('radio', { name: 'x3' }))
      await userEvent.tab()
      await userEvent.keyboard('{ArrowRight}')
      expect(onChange).not.toHaveBeenCalled()
    })
  })

  describe('when the value matches no option', () => {
    it('should check nothing and keep the first option reachable by Tab', async () => {
      render(<SegmentedSwitchText aria-label="Grid density" options={density} value={'x4' as 'x2'} onChange={() => {}} />)
      for (const radio of screen.getAllByRole('radio')) expect(radio).toHaveAttribute('aria-checked', 'false')
      await userEvent.tab()
      expect(screen.getByRole('radio', { name: 'x2' })).toHaveFocus()
    })
  })

  describe('when given a size and a device', () => {
    it('should expose them for the stylesheet', () => {
      render(<SegmentedSwitchText aria-labelledby="l" options={density} value="x2" onChange={() => {}} size="sm" device="mobile" />)
      const group = screen.getByRole('radiogroup')
      expect(group).toHaveAttribute('data-size', 'sm')
      expect(group).toHaveAttribute('data-device', 'mobile')
      expect(group).toHaveAttribute('aria-labelledby', 'l')
    })
  })
})

describe('SegmentedSwitchIcon', () => {
  const currency = [
    { value: 'mana', label: 'MANA', icon: <svg data-testid="mana" /> },
    { value: 'usd', label: 'USD', icon: <svg data-testid="usd" /> }
  ] as const

  describe('when only icons are shown', () => {
    it('should name each radio by its label and hide the icon from assistive technology', () => {
      render(<SegmentedSwitchIcon aria-label="Currency" options={currency} value="usd" onChange={() => {}} />)
      expect(screen.getByRole('radio', { name: 'USD' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.queryByText('MANA')).not.toBeInTheDocument()
      expect(screen.getByTestId('mana').parentElement).toHaveAttribute('aria-hidden', 'true')
    })
  })

  describe('when labels are shown', () => {
    it('should show the label text and no icon with display="label"', () => {
      render(<SegmentedSwitchIcon aria-label="Currency" options={currency} value="mana" onChange={() => {}} display="label" />)
      expect(screen.getByText('MANA')).toBeInTheDocument()
      expect(screen.queryByTestId('mana')).not.toBeInTheDocument()
      expect(screen.getByRole('radio', { name: 'MANA' })).not.toHaveAttribute('aria-label')
    })

    it('should show both with display="both"', () => {
      render(<SegmentedSwitchIcon aria-label="Currency" options={currency} value="mana" onChange={() => {}} display="both" />)
      expect(screen.getByText('USD')).toBeInTheDocument()
      expect(screen.getByTestId('usd')).toBeInTheDocument()
    })
  })

  describe('when an option is chosen with the keyboard', () => {
    it('should report its value', async () => {
      const onChange = vi.fn()
      render(<SegmentedSwitchIcon aria-label="Currency" options={currency} value="mana" onChange={onChange} />)
      await userEvent.tab()
      await userEvent.keyboard('{ArrowLeft}')
      expect(onChange).toHaveBeenCalledWith('usd')
    })
  })
})
