import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import {
  ShopStoreSettingsForm,
  ShopStoreSettingsPage,
  type ShopStoreCover,
  type ShopStoreLinkField
} from './ShopStoreSettings'

const COVERS: ShopStoreCover[] = [
  { key: 'a.jpeg', url: '/a.jpeg', label: 'Template cover 1', selected: true },
  { key: 'b.jpeg', url: '/b.jpeg', label: 'Template cover 2', selected: false }
]

const LINKS: ShopStoreLinkField[] = [
  { type: 'website', label: 'Website', value: '', placeholder: 'https://' },
  { type: 'twitter', label: 'Twitter handle', value: 'neon', prefix: 'https://www.twitter.com/' }
]

function renderForm(overrides: Partial<Parameters<typeof ShopStoreSettingsForm>[0]> = {}) {
  const props = {
    covers: COVERS,
    onPickCover: vi.fn(),
    onUpload: vi.fn(),
    description: 'Neon things',
    onDescription: vi.fn(),
    links: LINKS,
    onLink: vi.fn(),
    busy: false,
    canSave: true,
    onSave: vi.fn(),
    ...overrides
  }
  render(<ShopStoreSettingsForm {...props} />)
  return props
}

describe('ShopStoreSettingsPage', () => {
  it('titles the page, leads back to the store and opens the public store in a new tab', () => {
    render(
      <ShopStoreSettingsPage backHref="/shop/my-store" guestHref="/shop/creator/0xabc">
        <p>form</p>
      </ShopStoreSettingsPage>
    )

    expect(screen.getByRole('heading', { name: 'Store settings', level: 1 })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to your store' })).toHaveAttribute('href', '/shop/my-store')
    const guest = screen.getByRole('link', { name: 'See store as guest' })
    expect(guest).toHaveAttribute('href', '/shop/creator/0xabc')
    expect(guest).toHaveAttribute('target', '_blank')
    expect(screen.getByText('form')).toBeInTheDocument()
  })
})

describe('ShopStoreSettingsForm', () => {
  it('offers the covers as one choice, marks the chosen one and reports a pick', async () => {
    const props = renderForm()
    const group = screen.getByRole('group', { name: 'Store cover' })

    const first = within(group).getByRole('radio', { name: 'Template cover 1' })
    const second = within(group).getByRole('radio', { name: 'Template cover 2' })
    expect(first).toBeChecked()
    expect(second).not.toBeChecked()
    expect(second).toHaveAttribute('name', first.getAttribute('name'))
    await userEvent.click(second)

    expect(props.onPickCover).toHaveBeenCalledWith('b.jpeg')
  })

  it('reports a click on the cover already chosen, which keeps it over a picture still being read', async () => {
    const props = renderForm()

    await userEvent.click(screen.getByRole('radio', { name: 'Template cover 1' }))

    expect(props.onPickCover).toHaveBeenCalledOnce()
    expect(props.onPickCover).toHaveBeenCalledWith('a.jpeg')
  })

  it('hands the page a picture chosen in the uploader, and shows why it was refused', () => {
    const props = renderForm({ coverError: 'Maximum cover size is 1MB.' })
    const file = new File(['x'], 'mine.png', { type: 'image/png' })
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!

    fireEvent.change(input, { target: { files: [file] } })

    expect(screen.getByRole('button', { name: 'Upload your own' })).toBeEnabled()
    expect(props.onUpload).toHaveBeenCalledWith(file)
    expect(screen.getByText('Maximum cover size is 1MB.')).toBeInTheDocument()
  })

  it('announces a cover error and ties it to the covers and the chosen tile', () => {
    renderForm({ coverError: "We couldn't read that picture. Try another one." })

    expect(screen.getByRole('alert')).toHaveTextContent("We couldn't read that picture. Try another one.")
    expect(screen.getByRole('group', { name: 'Store cover' })).toHaveAccessibleDescription(
      "We couldn't read that picture. Try another one."
    )
    expect(screen.getByRole('radio', { name: 'Template cover 1' })).toHaveAccessibleDescription(
      "We couldn't read that picture. Try another one."
    )
    expect(screen.getByRole('radio', { name: 'Template cover 2' })).not.toHaveAccessibleDescription()
  })

  it('describes nothing and announces nothing without a cover error', () => {
    renderForm()

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('group', { name: 'Store cover' })).not.toHaveAccessibleDescription()
    expect(screen.getByRole('radio', { name: 'Template cover 1' })).not.toHaveAccessibleDescription()
  })

  it('shows a handle with the address it completes, and a website error on its field', () => {
    renderForm({ links: [{ ...LINKS[0]!, value: 'http://x', error: 'Link should start with https://' }, LINKS[1]!] })

    const twitter = screen.getByLabelText('Twitter handle')
    expect(twitter).toHaveValue('neon')
    expect(twitter).toHaveAccessibleDescription('https://www.twitter.com/')
    const website = screen.getByLabelText('Website')
    expect(website).toBeInvalid()
    expect(website).toHaveAccessibleDescription(expect.stringContaining('Link should start with https://'))
  })

  it('reports edits to the description and the links', () => {
    const props = renderForm()

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New' } })
    fireEvent.change(screen.getByLabelText('Twitter handle'), { target: { value: 'neon2' } })

    expect(props.onDescription).toHaveBeenCalledWith('New')
    expect(props.onLink).toHaveBeenCalledWith('twitter', 'neon2')
  })

  it('saves only when the page allows it', () => {
    const props = renderForm({ canSave: false })
    const save = screen.getByRole('button', { name: 'Save' })

    expect(save).toBeDisabled()
    fireEvent.submit(save.closest('form')!)
    expect(props.onSave).not.toHaveBeenCalled()
  })

  it('says what a save came to over its button', () => {
    renderForm({ status: <p>It was not saved.</p> })
    const said = screen.getByText('It was not saved.')
    expect(said.compareDocumentPosition(screen.getByTestId('store-settings-save'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('saves on submit', async () => {
    const props = renderForm()

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(props.onSave).toHaveBeenCalledOnce()
  })

  it('locks the fields while saving', () => {
    renderForm({ busy: true, canSave: false })

    expect(screen.getByLabelText('Description')).toBeDisabled()
    expect(screen.getByLabelText('Website')).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Template cover 2' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Upload your own' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled()
  })
})
