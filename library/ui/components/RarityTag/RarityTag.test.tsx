import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { RarityTag, type RarityTagProps } from './RarityTag'

describe('RarityTag', () => {
  describe('when rendered with a localized label', () => {
    it('should display the label and let Tab move past the tag', async () => {
      render(
        <>
          <button>Before</button>
          <RarityTag rarity="rare" label="Raro" />
          <button>After</button>
        </>
      )

      expect(screen.getByText('Raro')).toBeVisible()
      await userEvent.tab()
      expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus()
      await userEvent.tab()
      expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    })
  })

  describe('when supply is available', () => {
    it.each([
      [{ minted: 0, total: 1000 }, '0/1000'],
      [{ minted: 35, total: 1000 }, '35/1000'],
      [{ minted: 1000, total: 1000 }, '1000/1000']
    ] as const)('should display the valid supply %j', (count, text) => {
      render(<RarityTag rarity="base" label="Base" count={count} />)

      expect(screen.getByText(text)).toBeVisible()
    })
  })

  describe('when supply includes a localized accessible label', () => {
    it('should expose that label in place of the shorthand count', () => {
      render(
        <RarityTag
          rarity="rare"
          label="Raro"
          count={{ minted: 35, total: 1000, accessibleLabel: '35 de 1000 acuñados' }}
        />
      )

      expect(screen.getByText('35/1000')).toHaveAttribute('aria-hidden', 'true')
      expect(screen.getByText('35 de 1000 acuñados')).not.toHaveAttribute('aria-hidden')
    })
  })

  describe('when the accessible label is blank', () => {
    it('should expose the shorthand count to assistive technology', () => {
      render(
        <RarityTag
          rarity="rare"
          label="Rare"
          count={{ minted: 35, total: 1000, accessibleLabel: '   ' }}
        />
      )

      expect(screen.getByText('35/1000')).not.toHaveAttribute('aria-hidden')
    })
  })

  describe('when supply reaches the largest safe integer', () => {
    it('should show the count', () => {
      render(
        <RarityTag
          rarity="common"
          label="Common"
          count={{ minted: 1, total: Number.MAX_SAFE_INTEGER }}
        />
      )

      expect(screen.getByText(`1/${Number.MAX_SAFE_INTEGER}`)).toBeInTheDocument()
    })
  })

  describe('when supply is absent or invalid', () => {
    it.each([
      undefined,
      { minted: -1, total: 10 },
      { minted: 1.5, total: 10 },
      { minted: 3, total: 2 },
      { minted: 0, total: 0 },
      { minted: 1, total: 2.5 },
      { minted: 0, total: Infinity },
      { minted: NaN, total: 10 },
      { minted: 0, total: Number.MAX_SAFE_INTEGER + 1 },
      { minted: Number.MAX_SAFE_INTEGER + 1, total: Number.MAX_SAFE_INTEGER + 2 }
    ] satisfies RarityTagProps['count'][])('should show just the rarity for %j', (count) => {
      render(<RarityTag rarity="common" label="Common" count={count} />)

      expect(screen.getByText('Common').parentElement).toHaveTextContent(/^Common$/)
    })
  })
})
