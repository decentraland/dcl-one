import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Photo } from './Photo'

describe('Photo', () => {
  it('enables the HUD viewer after load and opens the menu independently', async () => {
    const onOpen = vi.fn()
    const onMenu = vi.fn()
    const user = userEvent.setup()
    render(
      <Photo
        src="/thumbnail.jpg"
        label="Open photo"
        waitForImage
        onOpen={onOpen}
        menu={{ label: 'Photo options', onClick: onMenu }}
      />
    )
    const open = screen.getByRole('button', { name: 'Open photo' })
    expect(open).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Photo options' })).not.toBeInTheDocument()
    fireEvent.load(open.querySelector('img')!)
    await user.click(screen.getByRole('button', { name: 'Photo options' }))
    expect(onMenu).toHaveBeenCalledOnce()
    expect(onOpen).not.toHaveBeenCalled()
    await user.click(open)
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('keeps the Sites viewer available if its private thumbnail fails', async () => {
    const onOpen = vi.fn()
    const user = userEvent.setup()
    render(
      <Photo
        src="/unavailable.jpg"
        label="Forest"
        privateLabel="private"
        loading="lazy"
        onOpen={onOpen}
      />
    )
    const open = screen.getByRole('button', { name: 'Forest, private' })
    const image = open.querySelector('img')!
    expect(image).toHaveAttribute('loading', 'lazy')
    fireEvent.error(image)
    expect(open.querySelector('img')).not.toBeInTheDocument()
    await user.click(open)
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it('keeps the Figma frame unless the host asks for the HUD tile', () => {
    const { container, rerender } = render(<Photo src="/thumbnail.jpg" label="Photo" />)
    expect(container.firstElementChild).not.toHaveAttribute('data-appearance')
    rerender(<Photo src="/thumbnail.jpg" label="Photo" appearance="hud" />)
    expect(container.firstElementChild).toHaveAttribute('data-appearance', 'hud')
  })

  it('offers the same viewer and options controls as a HUD tile', async () => {
    const onOpen = vi.fn()
    const onMenu = vi.fn()
    const user = userEvent.setup()
    render(
      <Photo
        appearance="hud"
        src="/thumbnail.jpg"
        label="Open photo"
        waitForImage
        onOpen={onOpen}
        menu={{ label: 'Photo options', expanded: true, onClick: onMenu }}
      />
    )
    const open = screen.getByRole('button', { name: 'Open photo' })
    expect(open).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Photo options' })).not.toBeInTheDocument()
    fireEvent.load(open.querySelector('img')!)
    const options = screen.getByRole('button', { name: 'Photo options' })
    expect(options).toHaveAttribute('aria-expanded', 'true')
    expect(options.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    await user.click(options)
    expect(onMenu).toHaveBeenCalledOnce()
    await user.click(open)
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it("draws the HUD tile's outline in the Cerise gradient and its options trigger on the shared dark square", () => {
    const sheet = readFileSync(join(process.cwd(), 'components/Photo/Photo.module.css'), 'utf8')
    const rule = (selector: string): string => {
      const start = sheet.indexOf(`${selector} {`)
      return start < 0 ? '' : sheet.slice(start, sheet.indexOf('}', start))
    }
    // The base frame's Cerise border image, 3px wide on the HUD tile.
    expect(rule('.root::after')).toMatch(/border-image: var\(--dcl-gradient-cerise\) 1;/)
    const outline = rule(".root[data-appearance='hud']::after")
    expect(outline).toMatch(/border-width: 3px;/)
    expect(outline).not.toMatch(/border-image|border-color/)
    // The HUD trigger keeps the base square: 40% black, 60% under the pointer.
    const placed = sheet.indexOf('The menu instance sits 10 px')
    const base = sheet.slice(sheet.lastIndexOf('{', placed), sheet.indexOf('}', placed))
    expect(base).toMatch(/background: var\(--dcl-transparencies-black-40\);/)
    expect(rule('\n  .menu:hover')).toMatch(/background: var\(--dcl-transparencies-black-60\);/)
    const trigger = rule(".root[data-appearance='hud'] .menu")
    expect(trigger).not.toMatch(/\b(background|width|height|top|right):/)
  })

  it('marks a photo picked in a selection, loaded or not', () => {
    const { container, rerender } = render(<Photo appearance="hud" src="/thumbnail.jpg" label="Photo" selected />)
    expect(container.firstElementChild).toHaveClass('selected')
    rerender(<Photo appearance="hud" src="/thumbnail.jpg" label="Photo" selected={false} />)
    expect(container.firstElementChild).not.toHaveClass('selected')
  })

  it('picks the photo from its corner checkbox without opening it', async () => {
    const onOpen = vi.fn()
    const onPick = vi.fn()
    const user = userEvent.setup()
    const { container, rerender } = render(
      <Photo appearance="hud" src="/thumbnail.jpg" label="Open photo" onOpen={onOpen} pick={{ label: 'Select photo', checked: false, onChange: onPick }} />
    )
    await user.click(screen.getByRole('checkbox', { name: 'Select photo' }))
    expect(onPick).toHaveBeenCalledWith(true)
    expect(onOpen).not.toHaveBeenCalled()
    expect(container.firstElementChild).not.toHaveClass('selected')
    rerender(
      <Photo appearance="hud" src="/thumbnail.jpg" label="Open photo" onOpen={onOpen} pick={{ label: 'Select photo', checked: true, shown: true, onChange: onPick }} />
    )
    expect(screen.getByRole('checkbox', { name: 'Select photo' })).toBeChecked()
    expect(container.firstElementChild).toHaveClass('selected')
    expect(container.firstElementChild).toHaveClass('picking')
    // While picking, the checkbox is the one control: the photo stays a pointer target only.
    expect(screen.queryByRole('button', { name: 'Open photo' })).toBeNull()
    const photo = container.querySelector('button[aria-label="Open photo"]') as HTMLButtonElement
    expect(photo).toHaveAttribute('aria-hidden', 'true')
    expect(photo).toHaveAttribute('tabindex', '-1')
    await user.click(photo)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('waits for the new thumbnail if the previous source was already ready', () => {
    const onOpen = vi.fn()
    const { rerender } = render(
      <Photo src="/first.jpg" label="Open photo" onOpen={onOpen} waitForImage />
    )
    const open = screen.getByRole('button', { name: 'Open photo' })
    fireEvent.load(open.querySelector('img')!)
    expect(open).toBeEnabled()
    rerender(<Photo src="/second.jpg" label="Open photo" onOpen={onOpen} waitForImage />)
    const next = screen.getByRole('button', { name: 'Open photo' })
    expect(next).toBeDisabled()
    fireEvent.error(next.querySelector('img')!)
    expect(next).toBeDisabled()
  })
})
