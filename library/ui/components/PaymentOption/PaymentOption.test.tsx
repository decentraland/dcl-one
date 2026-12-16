import { useState } from 'react'
import { render, screen } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PaymentOption, type PaymentOptionProps } from './PaymentOption'

// A radio row (the default): what each option of one choice gives besides the group's name and state.
type Row = Omit<Extract<PaymentOptionProps, { name: string }>, 'name' | 'checked' | 'onSelect'>

const CREDITS: Row = {
  value: 'credits',
  currency: 'credits',
  label: 'Credits',
  balanceLabel: 'Credits Balance:',
  balance: '200',
  price: '97'
}
const MANA: Row = {
  value: 'mana',
  currency: 'mana',
  label: 'Ethereum MANA',
  balanceLabel: 'MANA Balance:',
  balance: '1,000',
  price: '970',
  rate: '1 Credit = 10 MANA'
}
const POLYGON: Row = {
  value: 'polygon',
  currency: 'mana',
  label: 'Polygon MANA',
  balanceLabel: 'MANA Balance:',
  balance: '2,000',
  price: '970'
}

function Choice({ rows, initial, onPay }: { rows: Row[]; initial: string; onPay?: (value: string) => void }) {
  const [picked, setPicked] = useState(initial)
  return (
    <form
      aria-label="Pay"
      onSubmit={(event) => {
        event.preventDefault()
        onPay?.(picked)
      }}
    >
      <fieldset>
        <legend>Payment method</legend>
        {rows.map((row) => (
          <PaymentOption key={row.value} {...row} name="pay" checked={picked === row.value} onSelect={setPicked} />
        ))}
      </fieldset>
      <button type="submit">Buy</button>
    </form>
  )
}

describe('PaymentOption', () => {
  let user: UserEvent

  beforeEach(() => {
    user = userEvent.setup()
  })

  describe('when three rows make one choice', () => {
    it('should be three radios named by their labels, exactly one checked', () => {
      render(<Choice rows={[CREDITS, MANA, POLYGON]} initial="credits" />)
      const radios = screen.getAllByRole('radio')
      expect(radios).toHaveLength(3)
      expect(radios.map((radio) => radio.getAttribute('aria-labelledby') && radio.closest('label')?.dataset.checked)).toEqual([
        'true',
        undefined,
        undefined
      ])
      expect(screen.getByRole('radio', { name: 'Credits' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'Ethereum MANA' })).not.toBeChecked()
      expect(screen.getByRole('radio', { name: 'Polygon MANA' })).not.toBeChecked()
    })

    it('should describe each radio with its balance, price and rate, each read with its unit', () => {
      render(<Choice rows={[CREDITS, MANA]} initial="credits" />)
      // jsdom's computation drops the spaces between inline parts that a browser keeps.
      expect(screen.getByRole('radio', { name: 'Credits' })).toHaveAccessibleDescription(
        /^Credits Balance:\s*200\s*Credits\s*97\s*Credits$/
      )
      expect(screen.getByRole('radio', { name: 'Ethereum MANA' })).toHaveAccessibleDescription(
        /^MANA Balance:\s*1,000\s*MANA\s*970\s*MANA\s*1 Credit = 10 MANA$/
      )
    })

    it('should move the choice with the arrows, skipping a disabled row, and pay with the checked one', async () => {
      const onPay = vi.fn()
      render(
        <Choice
          rows={[CREDITS, { ...MANA, disabled: true, unavailableText: 'Not enough MANA' }, POLYGON]}
          initial="credits"
          onPay={onPay}
        />
      )
      screen.getByRole('radio', { name: 'Credits' }).focus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('radio', { name: 'Polygon MANA' })).toBeChecked()
      expect(screen.getByRole('radio', { name: 'Ethereum MANA' })).not.toBeChecked()
      await user.click(screen.getByRole('button', { name: 'Buy' }))
      expect(onPay).toHaveBeenCalledWith('polygon')
    })
  })

  describe('when a row is disabled', () => {
    it('should not be picked by a click and say why under its balance', async () => {
      render(<Choice rows={[{ ...CREDITS, disabled: true, unavailableText: 'Not enough Credits' }, MANA]} initial="mana" />)
      await user.click(screen.getByText('200'))
      const credits = screen.getByRole('radio', { name: 'Credits' })
      expect(credits).toBeDisabled()
      expect(credits).not.toBeChecked()
      expect(screen.getByRole('radio', { name: 'Ethereum MANA' })).toBeChecked()
      expect(credits).toHaveAccessibleDescription(expect.stringContaining('Not enough Credits'))
    })
  })

  describe('when the whole row is clicked', () => {
    it('should pick that row', async () => {
      render(<Choice rows={[CREDITS, MANA]} initial="credits" />)
      await user.click(screen.getByText('1,000'))
      expect(screen.getByRole('radio', { name: 'Ethereum MANA' })).toBeChecked()
    })
  })

  describe('when the buyer can tick several rows (multiple)', () => {
    function Ticks({ refused, onChange }: { refused?: boolean; onChange?: (row: string, next: boolean) => void }) {
      const [ticked, setTicked] = useState<Record<string, boolean>>({ credits: true, polygon: false })
      const row = (value: 'credits' | 'polygon', props: Omit<Row, 'value'>) => (
        <PaymentOption
          {...props}
          multiple
          testId={`row-${value}`}
          checked={ticked[value]!}
          disabled={value === 'polygon' && refused}
          unavailableText={value === 'polygon' && refused ? 'Not enough MANA' : undefined}
          onCheckedChange={(next) => {
            onChange?.(value, next)
            setTicked((all) => ({ ...all, [value]: next }))
          }}
        />
      )
      // A row's own fields, without the radio's value: a checkbox row is named by its testId.
      const fields = ({ currency, label, balanceLabel, balance, price }: Row) => ({ currency, label, balanceLabel, balance, price })
      return (
        <div role="group" aria-label="Payment method">
          {row('credits', fields(CREDITS))}
          {row('polygon', { ...fields(POLYGON), network: 'polygon' })}
        </div>
      )
    }

    it('should be independent checkboxes, each its own Tab stop, ticked together', async () => {
      render(<Ticks />)
      const credits = screen.getByRole('checkbox', { name: 'Credits' })
      const polygon = screen.getByRole('checkbox', { name: 'Polygon MANA' })
      expect(screen.queryByRole('radio')).toBeNull()
      credits.focus()
      await user.keyboard('{ArrowDown}')
      expect(credits).toHaveFocus()
      await user.tab()
      expect(polygon).toHaveFocus()
      await user.keyboard(' ')
      expect(credits).toBeChecked()
      expect(polygon).toBeChecked()
      await user.click(screen.getByText('Credits', { selector: '.label' }))
      expect(credits).not.toBeChecked()
      expect(polygon).toBeChecked()
    })

    it('should keep a refused row reachable with its reason, and report no press or Space on it', async () => {
      const onChange = vi.fn()
      render(<Ticks refused onChange={onChange} />)
      const polygon = screen.getByRole('checkbox', { name: 'Polygon MANA' })
      expect(polygon).toHaveAttribute('aria-disabled', 'true')
      expect(polygon).not.toBeDisabled()
      expect(polygon).toHaveAccessibleDescription(/Not enough MANA$/)
      await user.click(screen.getByText('Polygon MANA', { selector: '.label' }))
      polygon.focus()
      await user.keyboard(' ')
      expect(onChange).not.toHaveBeenCalled()
      expect(polygon).not.toBeChecked()
    })

    it("should draw Polygon's MANA marks for a Polygon row, read once with the unit", () => {
      render(<Ticks />)
      const polygon = screen.getByRole('checkbox', { name: 'Polygon MANA' })
      // jsdom's computation drops the spaces between inline parts that a browser keeps.
      expect(polygon).toHaveAccessibleDescription(/^MANA Balance:\s*2,000\s*MANA\s*970\s*MANA$/)
      expect(screen.getByTestId('row-polygon')).toBe(polygon)
      // The row's three MANA marks (the large one, the balance's and the price's) are Polygon's.
      const marks = polygon.closest('label')!.querySelectorAll('[data-network]')
      expect([...marks].map((mark) => mark.getAttribute('data-network'))).toEqual(['polygon', 'polygon', 'polygon'])
    })
  })
})
