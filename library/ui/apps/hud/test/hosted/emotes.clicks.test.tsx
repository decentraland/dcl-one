import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { EmotesWheel } from '../../features/emotes/EmotesWheel'
import { fakeSession } from '../harness'

describe('emotes wheel slot play', () => {
  it('clicking a filled slot plays that emote', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true, list: [{ slot: 1, urn: 'urn:wave', name: 'Wave' }], play: vi.fn() }
    render(<EmotesWheel emotes={s.emotes} />)
    fireEvent.click(screen.getByText('1')) // slot numbered 1 (bubbles to the slot's onClick)
    expect(vi.mocked(s.emotes.play)).toHaveBeenCalledWith('urn:wave')
  })

  it('empty slots do nothing', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true, list: [], play: vi.fn() }
    render(<EmotesWheel emotes={s.emotes} />)
    fireEvent.click(screen.getByText('3'))
    expect(vi.mocked(s.emotes.play)).not.toHaveBeenCalled()
  })

  it('"Customise [E]" — click and the E key both open the backpack on the Emotes tab', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true }
    const onCustomise = vi.fn()
    render(<EmotesWheel emotes={s.emotes} onCustomise={onCustomise} />)
    fireEvent.click(screen.getByRole('button', { name: /Customise/i }))
    expect(onCustomise).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'e' })
    expect(onCustomise).toHaveBeenCalledTimes(2)
  })

  it('the centre is one button named "Customise [E]" that holds the title and the hint', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true }
    const onCustomise = vi.fn()
    render(<EmotesWheel emotes={s.emotes} onCustomise={onCustomise} />)
    const centre = screen.getByRole('button', { name: 'Customise [E]' })
    expect(centre).toContainElement(screen.getByText('EMOTES'))
    expect(centre).toHaveAccessibleDescription(/while the wheel is closed/)
    fireEvent.click(screen.getByText('EMOTES')) // anywhere in the centre, not only its label
    expect(onCustomise).toHaveBeenCalledTimes(1)
  })
})

describe('emotes wheel number keys', () => {
  const wheel = (open = true) => {
    const s = fakeSession()
    s.emotes = {
      ...s.emotes,
      open,
      list: [
        { slot: 0, urn: 'urn:zero', name: 'Zero' },
        { slot: 3, urn: 'urn:three', name: 'Three' }
      ],
      play: vi.fn()
    }
    render(<EmotesWheel emotes={s.emotes} />)
    return vi.mocked(s.emotes.play)
  }

  it('a top-row digit plays the emote in the slot of that number', () => {
    const play = wheel()
    fireEvent.keyDown(window, { code: 'Digit3', key: '3' })
    expect(play).toHaveBeenLastCalledWith('urn:three')
    fireEvent.keyDown(window, { code: 'Digit0', key: '0' })
    expect(play).toHaveBeenLastCalledWith('urn:zero')
    expect(play).toHaveBeenCalledTimes(2)
  })

  it('reads the physical key, whatever the layout types with it', () => {
    const play = wheel()
    fireEvent.keyDown(window, { code: 'Digit3', key: '"' }) // AZERTY's unshifted 3
    expect(play).toHaveBeenCalledWith('urn:three')
  })

  it('an empty slot, a held key and a modifier chord play nothing', () => {
    const play = wheel()
    fireEvent.keyDown(window, { code: 'Digit7', key: '7' })
    fireEvent.keyDown(window, { code: 'Digit3', key: '3', repeat: true })
    fireEvent.keyDown(window, { code: 'Digit3', key: '3', ctrlKey: true })
    fireEvent.keyDown(window, { code: 'Digit3', key: '3', metaKey: true })
    fireEvent.keyDown(window, { code: 'Digit3', key: '3', altKey: true })
    expect(play).not.toHaveBeenCalled()
  })

  it('leaves the numpad to the engine, whose QuickEmoteN plays it', () => {
    const play = wheel()
    fireEvent.keyDown(window, { code: 'Numpad3', key: '3' })
    expect(play).not.toHaveBeenCalled()
  })

  it('a digit typed into a text field is the field\'s', () => {
    const play = wheel()
    const field = document.createElement('input')
    document.body.append(field)
    fireEvent.keyDown(field, { code: 'Digit3', key: '3' })
    field.remove()
    expect(play).not.toHaveBeenCalled()
  })

  it('does nothing while the wheel is closed', () => {
    const play = wheel(false)
    fireEvent.keyDown(window, { code: 'Digit3', key: '3' })
    expect(play).not.toHaveBeenCalled()
  })
})

describe('emotes wheel slot hover', () => {
  const rim = (slot: HTMLElement): string | null | undefined => slot.querySelector('svg > path[stroke]')?.getAttribute('stroke')

  it('a slot that holds an emote is highlighted under the pointer, and names its emote in the centre', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true, list: [{ slot: 1, urn: 'urn:wave', name: 'Wave' }] }
    render(<EmotesWheel emotes={s.emotes} />)
    const slot = screen.getByRole('button', { name: 'Emote slot 1: Wave' })
    const resting = rim(slot)
    expect(resting).not.toMatch(/^url\(/)

    fireEvent.mouseEnter(slot)
    expect(rim(slot)).toMatch(/^url\(#rim-/)
    expect(screen.getByRole('button', { name: 'Customise [E]' })).toHaveTextContent('Wave')

    fireEvent.mouseLeave(slot)
    expect(rim(slot)).toBe(resting)
    expect(screen.getByRole('button', { name: 'Customise [E]' })).not.toHaveTextContent('Wave')
  })

  it('an empty slot is not highlighted', () => {
    const s = fakeSession()
    s.emotes = { ...s.emotes, open: true, list: [] }
    render(<EmotesWheel emotes={s.emotes} />)
    const slot = screen.getByRole('button', { name: 'Emote slot 4' })
    fireEvent.mouseEnter(slot)
    expect(rim(slot)).not.toMatch(/^url\(/)
  })
})
