import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { GeneralFavoritesBlocked } from '../../foundations/icon-additions'
import { MarkAsFavorite, formatFavoriteCount } from './MarkAsFavorite'

describe('MarkAsFavorite', () => {
  describe('when the item is not a favorite', () => {
    it('should expose an unpressed toggle with the caller label', () => {
      render(<MarkAsFavorite selected={false} aria-label="Add Hat to favorites, 12 saves" />)
      const button = screen.getByRole('button', { name: 'Add Hat to favorites, 12 saves' })
      expect(button).toHaveAttribute('aria-pressed', 'false')
      expect(button).toHaveAttribute('type', 'button')
      expect(button).toHaveAttribute('data-state', 'default')
      expect(button).toBeEnabled()
    })

    it('should call onClick once when activated', () => {
      const onClick = vi.fn()
      render(<MarkAsFavorite selected={false} aria-label="Favorite" onClick={onClick} />)
      fireEvent.click(screen.getByRole('button', { name: 'Favorite' }))
      expect(onClick).toHaveBeenCalledTimes(1)
    })
  })

  describe('when the item is a favorite', () => {
    it('should expose a pressed toggle drawn as the selected heart', () => {
      render(<MarkAsFavorite selected aria-label="Remove from favorites" />)
      const button = screen.getByRole('button', { name: 'Remove from favorites' })
      expect(button).toHaveAttribute('aria-pressed', 'true')
      expect(button).toHaveAttribute('data-state', 'selected')
    })
  })

  describe('when a request is running', () => {
    it('should be busy, aria-disabled, ignore presses and keep the state it holds', () => {
      const onClick = vi.fn()
      render(<MarkAsFavorite selected busy aria-label="Remove from favorites" onClick={onClick} />)
      const button = screen.getByRole('button', { name: 'Remove from favorites' })
      expect(button).not.toHaveAttribute('disabled')
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).toHaveAttribute('aria-busy', 'true')
      expect(button).toHaveAttribute('aria-pressed', 'true')
      expect(button).toHaveAttribute('data-state', 'selected')
      fireEvent.click(button)
      expect(onClick).not.toHaveBeenCalled()
    })

    it('should take presses again and report the new state once the request ends', () => {
      const onClick = vi.fn()
      const { rerender } = render(<MarkAsFavorite selected={false} aria-label="Favorite" onClick={onClick} />)
      const button = screen.getByRole('button', { name: 'Favorite' })
      button.focus()
      rerender(<MarkAsFavorite selected={false} busy aria-label="Favorite" onClick={onClick} />)
      expect(button).toHaveFocus()
      rerender(<MarkAsFavorite selected aria-label="Favorite" onClick={onClick} />)
      expect(button).toHaveFocus()
      expect(button).toHaveAttribute('aria-pressed', 'true')
      expect(button).not.toHaveAttribute('aria-disabled')
      fireEvent.click(button)
      expect(onClick).toHaveBeenCalledTimes(1)
    })

    it('should not mark itself busy when idle', () => {
      render(<MarkAsFavorite selected={false} aria-label="Favorite" />)
      expect(screen.getByRole('button')).not.toHaveAttribute('aria-busy')
    })
  })

  describe('when the item cannot be favorited', () => {
    it('should stay focusable and aria-disabled, draw the crossed heart and ignore clicks', () => {
      const onClick = vi.fn()
      render(<MarkAsFavorite selected={false} blocked aria-label="Favorites unavailable" onClick={onClick} />)
      const button = screen.getByRole('button', { name: 'Favorites unavailable' })
      expect(button).not.toHaveAttribute('disabled')
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).toHaveAttribute('data-state', 'blocked')
      expect(button.querySelector('svg')?.outerHTML).toBe(
        renderToStaticMarkup(<GeneralFavoritesBlocked size={26} focusable="false" />)
      )
      fireEvent.click(button)
      expect(onClick).not.toHaveBeenCalled()
    })

    it('should show the blocked state and report no pressed state even when the item was selected', () => {
      render(<MarkAsFavorite selected blocked aria-label="Favorites unavailable" />)
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('data-state', 'blocked')
      expect(button).not.toHaveAttribute('aria-pressed')
    })
  })

  describe('when given a viewport, a class and other button props', () => {
    it.each(['mobile', 'responsive'] as const)('should mark the %s viewport', (viewport) => {
      render(<MarkAsFavorite selected={false} viewport={viewport} aria-label="Favorite" />)
      expect(screen.getByRole('button')).toHaveAttribute('data-viewport', viewport)
    })

    it('should merge the class and forward the rest', () => {
      render(<MarkAsFavorite selected={false} aria-label="Favorite" className="extra" id="fav" data-testid="heart" />)
      const button = screen.getByTestId('heart')
      expect(button.className.split(' ')).toEqual(expect.arrayContaining(['root', 'extra']))
      expect(button).toHaveAttribute('id', 'fav')
    })
  })

  describe('when sized', () => {
    it.each([
      ['xl', 32],
      ['lg', 26],
      ['md', 20],
      ['sm', 16]
    ] as const)('should draw the %s heart at %ipx', (size, px) => {
      render(<MarkAsFavorite selected={false} size={size} aria-label="Favorite" />)
      const svg = screen.getByRole('button').querySelector('svg')
      expect(svg).toHaveAttribute('width', String(px))
      expect(screen.getByRole('button')).toHaveAttribute('data-size', size)
    })

    it('should default to lg on desktop', () => {
      render(<MarkAsFavorite selected={false} aria-label="Favorite" />)
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('data-size', 'lg')
      expect(button).toHaveAttribute('data-viewport', 'desktop')
    })
  })

  it('should hide the glyphs from assistive technology', () => {
    render(<MarkAsFavorite selected blocked aria-label="Favorite" />)
    const glyph = screen.getByRole('button').firstElementChild
    expect(glyph).toHaveAttribute('aria-hidden', 'true')
  })

  describe('when given a count (the favorite counter)', () => {
    const digits = () => screen.getByRole('button').querySelector('[data-trend], .digits')

    it('should draw the pill with the heart and the count, md and light by default', () => {
      render(<MarkAsFavorite selected={false} count={12} aria-label="Favorite Hat, 12 saves" />)
      const button = screen.getByRole('button', { name: 'Favorite Hat, 12 saves' })
      expect(button.className.split(' ')).toContain('counter')
      expect(button).toHaveAttribute('data-size', 'md')
      expect(button).toHaveAttribute('data-theme', 'light')
      expect(button).toHaveAttribute('aria-pressed', 'false')
      expect(button).toHaveTextContent('12')
      expect(button.querySelector('svg')).toHaveAttribute('width', '20')
      expect(button).not.toHaveAttribute('data-viewport')
    })

    it('should draw the sm dark selected pill with a 16px heart', () => {
      render(<MarkAsFavorite selected count={3} size="sm" theme="dark" aria-label="Unfavorite" />)
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('data-size', 'sm')
      expect(button).toHaveAttribute('data-theme', 'dark')
      expect(button).toHaveAttribute('data-state', 'selected')
      expect(button).toHaveAttribute('aria-pressed', 'true')
      expect(button.querySelector('svg')).toHaveAttribute('width', '16')
    })

    it('should draw zero', () => {
      render(<MarkAsFavorite selected={false} count={0} aria-label="Favorite" />)
      expect(screen.getByRole('button')).toHaveTextContent(/^0$/)
    })

    it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
      'should keep the pill but draw no count for %s',
      (count) => {
        render(<MarkAsFavorite selected={false} count={count} aria-label="Favorite" />)
        const button = screen.getByRole('button')
        expect(button.className.split(' ')).toContain('counter')
        expect(button.querySelector('svg')).not.toBeNull()
        expect(button).toHaveTextContent(/^$/)
      }
    )

    it('should ignore presses while busy and keep the focusable button', () => {
      const onClick = vi.fn()
      render(<MarkAsFavorite selected busy count={4} aria-label="Favorite" onClick={onClick} />)
      const button = screen.getByRole('button')
      expect(button).toHaveAttribute('aria-busy', 'true')
      expect(button).toHaveAttribute('aria-disabled', 'true')
      expect(button).not.toHaveAttribute('disabled')
      fireEvent.click(button)
      expect(onClick).not.toHaveBeenCalled()
    })

    it('should call onClick when idle', () => {
      const onClick = vi.fn()
      render(<MarkAsFavorite selected={false} count={4} aria-label="Favorite" onClick={onClick} />)
      fireEvent.click(screen.getByRole('button'))
      expect(onClick).toHaveBeenCalledTimes(1)
    })

    it('should not animate the first count, rise when it grows and drop when it shrinks', () => {
      const { rerender } = render(<MarkAsFavorite selected={false} count={4} aria-label="Favorite" />)
      expect(digits()).not.toHaveAttribute('data-trend')
      rerender(<MarkAsFavorite selected count={5} aria-label="Favorite" />)
      expect(digits()).toHaveAttribute('data-trend', 'up')
      expect(digits()).toHaveTextContent('5')
      rerender(<MarkAsFavorite selected={false} count={4} aria-label="Favorite" />)
      expect(digits()).toHaveAttribute('data-trend', 'down')
      rerender(<MarkAsFavorite selected={false} count={4} aria-label="Favorite" />)
      expect(digits()).toHaveAttribute('data-trend', 'down')
    })

    it('should not animate a count that follows an invalid one', () => {
      const { rerender } = render(<MarkAsFavorite selected={false} count={-1} aria-label="Favorite" />)
      rerender(<MarkAsFavorite selected={false} count={7} aria-label="Favorite" />)
      expect(digits()).toHaveTextContent('7')
      expect(digits()).not.toHaveAttribute('data-trend')
    })

    it('should still reject the heart-only props at the type level', () => {
      // @ts-expect-error viewport is not allowed with count
      render(<MarkAsFavorite selected={false} count={1} viewport="mobile" aria-label="a" />)
      // @ts-expect-error blocked is not allowed with count
      render(<MarkAsFavorite selected={false} count={1} blocked aria-label="b" />)
      // @ts-expect-error theme needs count
      render(<MarkAsFavorite selected={false} theme="dark" aria-label="c" />)
      // @ts-expect-error the counter has no lg size
      render(<MarkAsFavorite selected={false} count={1} size="lg" aria-label="d" />)
      expect(screen.getAllByRole('button')).toHaveLength(4)
    })
  })

  describe('formatFavoriteCount', () => {
    it.each([
      [0, undefined, '0'],
      [999, undefined, '999'],
      [1000, undefined, '1K'],
      [1234, undefined, '1.2K'],
      [1_250_000, 'en-US', '1.3M'],
      [1234, 'not a locale!', '1.2K']
    ])('should show %i in %s as %s', (count, locale, expected) => {
      expect(formatFavoriteCount(count, locale)).toBe(expected)
    })

    it('should follow the locale', () => {
      expect(formatFavoriteCount(1234, 'es-ES')).toBe(new Intl.NumberFormat('es-ES', { notation: 'compact', maximumFractionDigits: 1 }).format(1234))
      expect(formatFavoriteCount(1234, 'es-ES')).not.toBe('1.2K')
    })
  })

  describe('motion', () => {
    const css = readFileSync(join(process.cwd(), 'components/MarkAsFavorite/MarkAsFavorite.module.css'), 'utf8')
    const motionBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: no-preference)'))

    it('should declare the 150ms ease-out transitions and count animations only without a reduced-motion preference', () => {
      expect(css.indexOf('@media (prefers-reduced-motion: no-preference)')).toBeGreaterThan(-1)
      expect(motionBlock).toMatch(/background-color 150ms ease-out/)
      expect(motionBlock).toMatch(/\[data-trend='up'\][^}]*animation: fav-count-rise 150ms ease-out/)
      expect(motionBlock).toMatch(/\[data-trend='down'\][^}]*animation: fav-count-drop 150ms ease-out/)
      const outside = css.slice(0, css.indexOf('@media (prefers-reduced-motion: no-preference)'))
      expect(outside).not.toMatch(/\b(transition|animation):/)
    })
  })
})
