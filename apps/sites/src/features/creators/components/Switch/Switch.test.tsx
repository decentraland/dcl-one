// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Switch } from './Switch'

it('toggles on Enter without submitting the form it is in', async () => {
  const onChange = vi.fn()
  const onSubmit = vi.fn(event => event.preventDefault())
  render(
    <form onSubmit={onSubmit}>
      <input aria-label="Price" />
      <Switch checked={false} onChange={onChange} label="Expiration date" testId="expiration" />
      <button type="submit">Sell</button>
    </form>
  )
  screen.getByTestId('expiration').focus()
  await userEvent.keyboard('{Enter}')
  expect(onChange).toHaveBeenCalledExactlyOnceWith(true)
  expect(onSubmit).not.toHaveBeenCalled()
})

it('takes its name once inside a label that shows the same text', () => {
  render(
    <label>
      <Switch checked={false} onChange={vi.fn()} label="Summer campaign" testId="campaign" />
      <span>Summer campaign</span>
    </label>
  )
  expect(screen.getByRole('switch', { name: 'Summer campaign' })).toBeInTheDocument()
})
