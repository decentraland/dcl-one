import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import { PREVIEW_MIN_ZOOM } from '@explorer-core/engine/protocol'
import { previewFocusFor } from '@explorer-core/features/backpack/previewFocus'
import { fakeProfileState, fakeSession } from '../harness'

describe('avatar preview focus', () => {
  it('maps categories to the part of the avatar the camera frames', () => {
    expect(['eyes', 'hair', 'hat', 'mask', 'facial_hair'].map(previewFocusFor)).toEqual(['head', 'head', 'head', 'head', 'head'])
    expect(previewFocusFor('upper_body')).toBe('top')
    expect(previewFocusFor('lower_body')).toBe('bottom')
    expect(previewFocusFor('feet')).toBe('shoes')
    expect(['all', 'body_shape', 'hands_wear', 'skin'].map(previewFocusFor)).toEqual(['body', 'body', 'body', 'body'])
  })

  it('picking a category moves the camera, and clearing it goes back to the whole avatar', () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, list: [{ urn: 'urn:x', name: 'X', rarity: 'base', category: 'eyes', equipped: false }], total: 1, focus: vi.fn() }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    expect(backpack.focus).toHaveBeenLastCalledWith('body')
    fireEvent.click(screen.getByRole('button', { name: 'Eyes' }))
    expect(backpack.focus).toHaveBeenLastCalledWith('head')
    fireEvent.click(screen.getByRole('button', { name: 'Feet' }))
    expect(backpack.focus).toHaveBeenLastCalledWith('shoes')
    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    expect(backpack.focus).toHaveBeenLastCalledWith('body')
  })

  it('fits once per click and restores category framing on a wearable change', () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, focus: vi.fn(), zoom: vi.fn() }
    const hat = { urn: 'urn:hat', category: 'hat', equipped: true, name: 'Hat', rarity: 'base' }
    const page = (urn: string) => (
      <BackpackPage backpack={{ ...backpack, equipped: [{ ...hat, urn }] }} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />
    )
    const view = render(page('urn:hat'))
    fireEvent.click(screen.getByRole('button', { name: 'Eyes' }))
    const fit = screen.getByRole('button', { name: 'Fit avatar in view' })
    fireEvent.click(fit)
    fireEvent.click(fit)
    expect(fit).not.toHaveAttribute('aria-pressed')
    expect(backpack.focus).toHaveBeenLastCalledWith('body')
    expect(backpack.zoom.mock.calls).toEqual([[PREVIEW_MIN_ZOOM, 0.5], [PREVIEW_MIN_ZOOM, 0.5]])
    view.rerender(page('urn:hat'))
    expect(backpack.zoom).toHaveBeenCalledTimes(2)
    view.rerender(page('urn:new-hat'))
    expect(backpack.focus).toHaveBeenLastCalledWith('head', true)
    expect(backpack.zoom).toHaveBeenLastCalledWith(1, 0.5, 'outfit')
    fireEvent.click(fit)
    fireEvent.click(screen.getByRole('button', { name: 'Feet' }))
    expect(backpack.focus).toHaveBeenLastCalledWith('shoes')
    expect(backpack.zoom).toHaveBeenLastCalledWith(1, 0.5)
  })

  it('discards wheel and pan input queued for the previous wearable', async () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, focus: vi.fn(), scroll: vi.fn(), pan: vi.fn(), zoom: vi.fn() }
    const props = { emotes: s.emotes, profile: fakeProfileState(), onNavigate: vi.fn(), setEngineViewport: vi.fn() }
    const view = render(<BackpackPage {...props} backpack={backpack} />)
    const surface = screen.getByTestId('avatar-drag-surface')
    fireEvent.wheel(surface, { deltaY: -100 })
    fireEvent.pointerDown(surface, { button: 2, pointerId: 1, clientY: 100 })
    fireEvent.pointerMove(surface, { pointerId: 1, clientY: 110 })
    fireEvent.pointerUp(surface, { pointerId: 1 })
    backpack.focus.mockClear()
    const hat = { urn: 'urn:hat', category: 'hat', equipped: true, name: 'Hat', rarity: 'base' }
    view.rerender(<BackpackPage {...props} backpack={{ ...backpack, equipped: [hat] }} />)
    expect(backpack.focus).toHaveBeenCalledWith('body', true)
    fireEvent.wheel(surface, { deltaY: -100 })
    await waitFor(() => expect(backpack.scroll).toHaveBeenCalledWith(6))
    expect(backpack.scroll).toHaveBeenCalledTimes(1)
    expect(backpack.pan).not.toHaveBeenCalled()
    expect(backpack.zoom).not.toHaveBeenCalled()
  })

  it('holds the wide framing against pan and outward scroll, then restores the category on inward scroll', async () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, focus: vi.fn(), scroll: vi.fn(), pan: vi.fn(), zoom: vi.fn() }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    const fit = screen.getByRole('button', { name: 'Fit avatar in view' })
    const surface = screen.getByTestId('avatar-drag-surface')
    fireEvent.click(screen.getByRole('button', { name: 'Eyes' }))
    fireEvent.click(fit)
    fireEvent.pointerDown(surface, { button: 2, pointerId: 1, clientY: 100 })
    fireEvent.pointerMove(surface, { pointerId: 1, clientY: 110 })
    fireEvent.pointerUp(surface, { pointerId: 1 })
    fireEvent.wheel(surface, { deltaY: 100 })
    expect(backpack.zoom).toHaveBeenLastCalledWith(PREVIEW_MIN_ZOOM, 0.5)
    act(() => {
      for (let i = 0; i < 4; i++) fireEvent.wheel(surface, { deltaY: -3 })
    })
    await waitFor(() => expect(backpack.zoom).toHaveBeenCalledTimes(2))
    expect(fit).not.toHaveAttribute('aria-pressed')
    expect(backpack.focus).toHaveBeenLastCalledWith('head')
    expect(backpack.zoom).toHaveBeenLastCalledWith(1, 0.5)
    fireEvent.wheel(surface, { deltaY: -100 })
    await waitFor(() => expect(backpack.scroll).toHaveBeenCalledWith(6))
    expect(backpack.pan).not.toHaveBeenCalled()
  })

  it('hands the wheel and the right drag over the avatar to the camera on the wearables, and neither on the emotes', async () => {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, scroll: vi.fn(), pan: vi.fn(), zoom: vi.fn() }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
    const surface = screen.getByTestId('avatar-drag-surface')
    const drag = (): void => {
      fireEvent.pointerDown(surface, { button: 2, pointerId: 1, clientX: 0, clientY: 100 })
      fireEvent.pointerMove(surface, { pointerId: 1, clientX: 0, clientY: 110 })
      fireEvent.pointerUp(surface, { pointerId: 1 })
    }
    fireEvent.wheel(surface, { deltaY: -100 })
    drag()
    await waitFor(() => expect(backpack.scroll).toHaveBeenCalledWith(6))
    expect(backpack.pan).toHaveBeenCalledWith(10)

    fireEvent.click(screen.getByRole('button', { name: 'Emotes' }))
    fireEvent.wheel(surface, { deltaY: -100 })
    drag()
    await new Promise((r) => setTimeout(r, 40))
    expect(backpack.scroll).toHaveBeenCalledTimes(1)
    expect(backpack.pan).toHaveBeenCalledTimes(1)
    expect(backpack.zoom).not.toHaveBeenCalled()
  })
})
