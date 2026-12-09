import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ToggleIconTextButton } from './ToggleIconTextButton'

const icon = <svg data-testid="glyph" />

describe('ToggleIconTextButton', () => {
  describe('when it renders with only the required props', () => {
    it('should be a native toggle button named by its label, with a hidden icon', () => {
      render(<ToggleIconTextButton label="Wearables" icon={icon} selected={false} />)
      const button = screen.getByRole('button', { name: 'Wearables', pressed: false })
      expect(button).toHaveAttribute('type', 'button')
      expect(button).toHaveAttribute('data-product', 'web')
      expect(button).toHaveAttribute('data-size', 'md')
      expect(button).toHaveAttribute('data-viewport', 'desktop')
      expect(screen.getByTestId('glyph').parentElement).toHaveAttribute('aria-hidden', 'true')
    })
  })

  describe('when it is selected', () => {
    it('should expose the pressed state', () => {
      render(<ToggleIconTextButton label="Emotes" icon={icon} selected />)
      expect(screen.getByRole('button', { name: 'Emotes', pressed: true })).toBeInTheDocument()
    })
  })

  describe('when a product, size, viewport and class are given', () => {
    it('should expose them and keep its own class', () => {
      render(
        <ToggleIconTextButton
          label="Places"
          icon={icon}
          selected
          product="explorer"
          size="xl"
          viewport="responsive"
          className="extra"
        />
      )
      const button = screen.getByRole('button', { name: 'Places' })
      expect(button).toHaveAttribute('data-product', 'explorer')
      expect(button).toHaveAttribute('data-size', 'xl')
      expect(button).toHaveAttribute('data-viewport', 'responsive')
      expect(button.className.split(' ')).toHaveLength(2)
      expect(button.className).toMatch(/extra/)
    })
  })

  describe('when it is clicked', () => {
    it('should call onClick and forward its ref to the button', async () => {
      const onClick = vi.fn()
      const ref = createRef<HTMLButtonElement>()
      render(<ToggleIconTextButton ref={ref} label="Friends" icon={icon} selected={false} onClick={onClick} />)
      await userEvent.click(screen.getByRole('button', { name: 'Friends' }))
      expect(onClick).toHaveBeenCalledTimes(1)
      expect(ref.current).toBe(screen.getByRole('button', { name: 'Friends' }))
    })
  })

  describe('when it is disabled', () => {
    it('should be natively disabled and ignore clicks and the keyboard', async () => {
      const onClick = vi.fn()
      render(<ToggleIconTextButton label="Shop" icon={icon} selected={false} disabled onClick={onClick} />)
      const button = screen.getByRole('button', { name: 'Shop' })
      expect(button).toBeDisabled()
      await userEvent.click(button)
      await userEvent.keyboard('{Enter}')
      expect(onClick).not.toHaveBeenCalled()
    })
  })

  describe('when it is inside a form', () => {
    it('should not submit the form', async () => {
      const onSubmit = vi.fn((event: Event) => event.preventDefault())
      render(
        <form onSubmit={(event) => onSubmit(event.nativeEvent)}>
          <ToggleIconTextButton label="Filter" icon={icon} selected={false} />
        </form>
      )
      await userEvent.click(screen.getByRole('button', { name: 'Filter' }))
      expect(onSubmit).not.toHaveBeenCalled()
    })
  })

  describe.each(['', '   ', undefined as unknown as string])('when the label is %j', (label) => {
    it('should throw instead of rendering a nameless button', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(() => render(<ToggleIconTextButton label={label} icon={icon} selected={false} />)).toThrow(
        'ToggleIconTextButton requires a non-empty label'
      )
    })
  })

  describe('when its stylesheet is read', () => {
    const css = readFileSync(
      join(process.cwd(), 'components/ToggleIconTextButton/ToggleIconTextButton.module.css'),
      'utf8'
    )
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))

    it('should animate the fill and the label colour between states', () => {
      expect(css).toMatch(/transition:\s*background-color 100ms ease-out,\s*color 100ms ease-out;/)
    })

    it('should turn the animation off under reduced motion', () => {
      expect(reduced).toMatch(/\.root \{\s*transition: none;/)
    })
  })
})
