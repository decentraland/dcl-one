// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
const io = vi.hoisted(() => ({
  build: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  findBrowser: vi.fn(),
  openSession: vi.fn(),
  close: vi.fn()
}))
vi.mock('vite', () => ({ build: io.build }))
vi.mock('node:fs/promises', () => ({ mkdtemp: io.mkdtemp, rm: io.rm }))
vi.mock('../figma/review/scripts/capture-browser.mjs', () => ({
  findBrowser: io.findBrowser,
  openSession: io.openSession
}))
import setup, { WARM_UP_ENTRY } from './consumer-global-setup'

describe('consumer global setup', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    io.mkdtemp.mockResolvedValue('/scratch/warm-up')
    io.rm.mockResolvedValue(undefined)
    io.build.mockResolvedValue(undefined)
    io.findBrowser.mockResolvedValue('/usr/bin/chromium')
    io.close.mockResolvedValue(undefined)
    io.openSession.mockResolvedValue({ close: io.close })
  })

  it('should build the warm-up fixture, start and close Chromium, then remove its scratch folder', async () => {
    await setup()
    expect(io.build.mock.calls[0]![0].build.lib.entry).toMatch(new RegExp(`${WARM_UP_ENTRY}$`))
    expect(io.build.mock.calls[0]![0].build.outDir).toBe('/scratch/warm-up')
    expect(io.openSession).toHaveBeenCalledWith('/usr/bin/chromium')
    expect(io.close).toHaveBeenCalledOnce()
    expect(io.rm).toHaveBeenCalledWith('/scratch/warm-up', { recursive: true, force: true })
  })

  it('should reject with the build error, start no browser and still remove its scratch folder', async () => {
    io.build.mockRejectedValue(new Error('fixture failed to build'))
    await expect(setup()).rejects.toThrow('fixture failed to build')
    expect(io.openSession).not.toHaveBeenCalled()
    expect(io.rm).toHaveBeenCalledWith('/scratch/warm-up', { recursive: true, force: true })
  })

  it('should reject with the browser lookup error when no browser is installed and remove its scratch folder', async () => {
    io.findBrowser.mockRejectedValue(new Error('No browser found'))
    await expect(setup()).rejects.toThrow('No browser found')
    expect(io.rm).toHaveBeenCalledWith('/scratch/warm-up', { recursive: true, force: true })
  })

  it('should reject when Chromium does not start and remove its scratch folder', async () => {
    io.openSession.mockRejectedValue(new Error('Chromium did not start'))
    await expect(setup()).rejects.toThrow('Chromium did not start')
    expect(io.close).not.toHaveBeenCalled()
    expect(io.rm).toHaveBeenCalledWith('/scratch/warm-up', { recursive: true, force: true })
  })
})
