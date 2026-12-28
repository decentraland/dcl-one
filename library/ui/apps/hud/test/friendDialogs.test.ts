import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { native, showConfirmation } = vi.hoisted(() => ({ native: { value: false }, showConfirmation: vi.fn() }))
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), isNativeHud: () => native.value }))
vi.mock('../design', async (original) => ({ ...(await original<object>()), showConfirmation }))

const { reportUser } = await import('../features/friends/friendDialogs')
const { siteUrl } = await import('@hud-host')

const ME = '0x00000000000000000000000000000000000000aa'
const OTHER = '0x00000000000000000000000000000000000000bb'
const FORM = siteUrl(`/report/players?player_address=${ME}&reported_address=${OTHER}`)

beforeEach(() => {
  native.value = false
  showConfirmation.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('reportUser', () => {
  it('opens the form for both accounts in a tab on the web', async () => {
    showConfirmation.mockResolvedValue(true)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const external = vi.fn(async () => true)
    await reportUser(ME, OTHER, external)
    expect(open).toHaveBeenCalledWith(FORM, '_blank', 'noopener')
    expect(external).not.toHaveBeenCalled()
    expect(showConfirmation).toHaveBeenCalledWith(expect.objectContaining({ text: 'You will be redirected to a web form', image: expect.any(String), cancelLabel: 'Cancel', confirmLabel: 'Report' }))
    expect(showConfirmation.mock.calls[0][0]).not.toHaveProperty('imageRim')
  })

  it('hands the form to the engine on native, where the HUD has no tabs', async () => {
    native.value = true
    showConfirmation.mockResolvedValue(true)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const external = vi.fn(async () => true)
    await reportUser(ME, OTHER, external)
    expect(external).toHaveBeenCalledWith(FORM)
    expect(open).not.toHaveBeenCalled()
  })

  it('opens nothing when the confirmation is cancelled', async () => {
    native.value = true
    showConfirmation.mockResolvedValue(false)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const external = vi.fn(async () => true)
    await reportUser(ME, OTHER, external)
    expect(external).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})
