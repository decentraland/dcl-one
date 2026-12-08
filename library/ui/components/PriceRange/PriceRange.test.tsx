import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PriceRange, type PriceRangeProps } from './PriceRange'

const slider = { low: 10, high: 90, onChange: () => {}, lowLabel: 'Minimum price slider', highLabel: 'Maximum price slider' }
const field = (name: string, value: string, onChange = vi.fn()) => ({ label: name, 'aria-label': `${name} price`, value, onChange })

function renderRange(props: Partial<PriceRangeProps> = {}) {
  return render(
    <PriceRange min={field('Min', '10')} max={field('Max', '90')} to="to" slider={slider} ends={['1', '1,000']} {...props} />
  )
}

describe('PriceRange', () => {
  describe('when rendered with both fields', () => {
    it('should show the two named fields either side of "to", the two sliders and the two ends', () => {
      renderRange()
      expect(screen.getByRole('spinbutton', { name: 'Min price' })).toHaveValue(10)
      expect(screen.getByRole('spinbutton', { name: 'Max price' })).toHaveValue(90)
      expect(screen.getByText('to')).toBeInTheDocument()
      expect(screen.getAllByRole('slider')).toHaveLength(2)
      expect(screen.getByText('1')).toBeInTheDocument()
      expect(screen.getByText('1,000')).toBeInTheDocument()
    })

    it('should hide the number fields\' browser arrows', () => {
      renderRange()
      for (const name of ['Min price', 'Max price'])
        expect(screen.getByRole('spinbutton', { name })).toHaveAttribute('data-steppers', 'hidden')
    })
  })

  describe('when a field is typed in', () => {
    it('should hand the typed text to that field alone', () => {
      const onMin = vi.fn()
      const onMax = vi.fn()
      renderRange({ min: field('Min', '', onMin), max: field('Max', '', onMax) })
      fireEvent.change(screen.getByRole('spinbutton', { name: 'Min price' }), { target: { value: '25' } })
      expect(onMin).toHaveBeenCalledWith('25')
      expect(onMax).not.toHaveBeenCalled()
    })
  })

  describe('when a field is empty', () => {
    it('should show the 0 placeholder and no value', () => {
      renderRange({ min: field('Min', '') })
      const min = screen.getByRole('spinbutton', { name: 'Min price' })
      expect(min).toHaveValue(null)
      expect(min).toHaveAttribute('placeholder', '0')
    })
  })

  describe('when a text field receives non-numeric text', () => {
    it('should pass it through unchanged for the caller to refuse', () => {
      const onMin = vi.fn()
      renderRange({ inputType: 'text', inputMode: 'decimal', min: field('Min', '', onMin) })
      const min = screen.getByRole('textbox', { name: 'Min price' })
      expect(min).toHaveAttribute('inputmode', 'decimal')
      expect(min).not.toHaveAttribute('min')
      fireEvent.change(min, { target: { value: 'abc' } })
      expect(onMin).toHaveBeenCalledWith('abc')
    })
  })

  describe('when the caller refuses the bounds (min above max)', () => {
    it('should mark both fields invalid', () => {
      renderRange({ min: field('Min', '90'), max: field('Max', '10'), invalid: true })
      expect(screen.getByRole('spinbutton', { name: 'Min price' })).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByRole('spinbutton', { name: 'Max price' })).toHaveAttribute('aria-invalid', 'true')
    })

    it('should not mark the fields invalid while the bounds are accepted', () => {
      renderRange()
      expect(screen.getByRole('spinbutton', { name: 'Min price' })).not.toHaveAttribute('aria-invalid')
    })
  })

  describe('when only one field is given', () => {
    it('should render the slider alone, with no fields', () => {
      renderRange({ max: undefined })
      expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
      expect(screen.getAllByRole('slider')).toHaveLength(2)
    })
  })

  describe('when a field commits on blur or Enter', () => {
    it('should forward the blur and key events', () => {
      const onBlur = vi.fn()
      const onKeyDown = vi.fn()
      renderRange({ min: { ...field('Min', '5'), onBlur, onKeyDown } })
      const min = screen.getByRole('spinbutton', { name: 'Min price' })
      fireEvent.keyDown(min, { key: 'Enter' })
      fireEvent.blur(min)
      expect(onKeyDown).toHaveBeenCalledTimes(1)
      expect(onBlur).toHaveBeenCalledTimes(1)
    })
  })
})
