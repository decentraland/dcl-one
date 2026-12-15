import { describe, it, expect } from 'vitest'
import type { Setting } from '@explorer-core/engine/protocol'
import { currentPreset, presetTargets } from '../../bridge-scene/src/domains/graphicsPresets'

const variants = (...names: string[]): Setting['namedVariants'] => names.map((name) => ({ name, description: '' }))
const setting = (name: string, value: number, names: string[] = []): Setting => ({
  name,
  category: 'Graphics',
  description: '',
  minValue: 0,
  maxValue: 300,
  namedVariants: variants(...names),
  value,
  default: value,
  stepSize: 1,
  disabled: false
})
const OFF_ON = ['Off', 'On']
const FXAA = ['Off', 'FXAA (Low)', 'FXAA (High)']
const MSAA = [...FXAA, 'MSAA 2x', 'MSAA 4x', 'MSAA 8x']

// The engine's defaults, the Medium preset, as the web build publishes them: no VSync, no MSAA,
// no SSAO. Jiggle Bones is off by default but on in Medium.
const webDefaults = (): Setting[] => [
  setting('Target Frame Rate', 1, ['30 fps', '60 fps', '120 fps', '144 fps', 'Max']),
  setting('Render Resolution', 100),
  setting('Anti-aliasing', 2, FXAA),
  setting('Bloom', 1, OFF_ON),
  setting('Avatar Outline', 1, OFF_ON),
  setting('Jiggle Bones', 0, OFF_ON),
  setting('Shadow settings', 1, ['Off', 'Low', 'High']),
  setting('Shadow Distance', 20),
  setting('Light Count', 6),
  setting('Shadow Caster Count', 3),
  setting('Lens Flare', 1, OFF_ON),
  setting('Depth of Field', 2, ['Off', 'Low', 'High']),
  setting('Fog', 1, OFF_ON),
  setting('Sky Reflections', 1, ['Low', 'High']),
  setting('Distant Scene Rendering', 1, ['Off', 'Normal', 'Ultra']),
  setting('Live Scene Ring', 1),
  setting('Near LOD Ring', 3),
  setting('Far LOD Ring', 20),
  setting('Imposter Ring', 150),
  { ...setting('Landscape Distance', 1000), minValue: 500, maxValue: 7000 }
]
const nativeDefaults = (): Setting[] => [
  ...webDefaults().filter((s) => s.name !== 'Anti-aliasing'),
  setting('Anti-aliasing', 2, MSAA),
  setting('VSync', 1, OFF_ON),
  setting('SSAO', 0, ['Off', 'Low', 'High'])
]
const withValue = (list: Setting[], name: string, value: number): Setting[] =>
  list.map((s) => (s.name === name ? { ...s, value } : s))
const target = (list: Setting[], preset: number, name: string): number | undefined =>
  presetTargets(list, preset).find((t) => t.name === name)?.value

describe('graphics presets', () => {
  it('Medium is the engine defaults, with Jiggle Bones on, on the web and natively', () => {
    expect(currentPreset(webDefaults())).toBe(3)
    expect(currentPreset(withValue(webDefaults(), 'Jiggle Bones', 1))).toBe(1)
    expect(currentPreset(withValue(nativeDefaults(), 'Jiggle Bones', 1))).toBe(1)
  })

  it('a setting disabled for the run does not stop its preset matching', () => {
    const medium = withValue(webDefaults(), 'Jiggle Bones', 1)
    const fpsForTheRun = withValue(medium, 'Target Frame Rate', 4)
    expect(currentPreset(fpsForTheRun)).toBe(3)
    const disabled = fpsForTheRun.map((s) => (s.name === 'Target Frame Rate' ? { ...s, disabled: true } : s))
    expect(currentPreset(disabled)).toBe(1)
  })

  it('a setting disabled by another one leaves that one to decide the match', () => {
    const msaa = withValue(withValue(nativeDefaults(), 'Jiggle Bones', 1), 'Anti-aliasing', 3)
    const dofOff = msaa.map((s) => (s.name === 'Depth of Field' ? { ...s, value: 0, disabled: true } : s))
    expect(currentPreset(dofOff)).toBe(3)
  })

  it('Medium reads each setting off its published default', () => {
    const list = webDefaults().map((s) => (s.name === 'Shadow Distance' ? { ...s, default: 35 } : s))
    expect(target(list, 1, 'Shadow Distance')).toBe(35)
  })

  it('every preset keeps depth of field and uses no MSAA', () => {
    for (const preset of [0, 1, 2]) {
      expect(target(nativeDefaults(), preset, 'Depth of Field')).toBe(2)
      expect(target(nativeDefaults(), preset, 'Anti-aliasing')).toBeLessThan(3)
    }
    expect(target(nativeDefaults(), 2, 'Anti-aliasing')).toBe(2)
  })

  it('every preset uses the default bloom', () => {
    for (const preset of [0, 1, 2]) {
      expect(target(nativeDefaults(), preset, 'Bloom')).toBe(1)
    }
  })

  it('Low turns off the costly features', () => {
    const low = Object.fromEntries(presetTargets(nativeDefaults(), 0).map((t) => [t.name, t.value]))
    expect(low).toMatchObject({
      'Target Frame Rate': 0,
      VSync: 0,
      'Render Resolution': 50,
      'Anti-aliasing': 0,
      'Shadow settings': 0,
      'Light Count': 0,
      'Lens Flare': 0,
      'Landscape Distance': 500
    })
  })

  it('sets the Landscape Distance: 500 m on Low, the default on Medium, 7000 m on High', () => {
    expect(target(webDefaults(), 0, 'Landscape Distance')).toBe(500)
    expect(target(webDefaults(), 1, 'Landscape Distance')).toBe(1000)
    expect(target(nativeDefaults(), 2, 'Landscape Distance')).toBe(7000)
  })

  it('presets include the scene loading rings, and skip what the engine does not publish', () => {
    const names = presetTargets(nativeDefaults(), 2).map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['Distant Scene Rendering', 'Live Scene Ring', 'Near LOD Ring', 'Far LOD Ring', 'Imposter Ring']))
    expect(presetTargets(webDefaults(), 0).map((t) => t.name)).not.toContain('SSAO')
    expect(presetTargets(nativeDefaults(), 0).map((t) => t.name)).toContain('SSAO')
  })

  it('Low and High load scenes differently: Low keeps far scenes cheap, High reaches further', () => {
    const scene = (preset: number): Record<string, number | undefined> =>
      Object.fromEntries(['Distant Scene Rendering', 'Live Scene Ring', 'Near LOD Ring', 'Far LOD Ring', 'Imposter Ring'].map((n) => [n, target(webDefaults(), preset, n)]))
    expect(scene(0)).toEqual({ 'Distant Scene Rendering': 1, 'Live Scene Ring': 1, 'Near LOD Ring': 2, 'Far LOD Ring': 12, 'Imposter Ring': 50 })
    expect(scene(2)).toEqual({ 'Distant Scene Rendering': 2, 'Live Scene Ring': 2, 'Near LOD Ring': 4, 'Far LOD Ring': 30, 'Imposter Ring': 150 })
  })

  it('reads as Custom once a preset setting differs', () => {
    const medium = withValue(webDefaults(), 'Jiggle Bones', 1)
    expect(currentPreset(withValue(medium, 'Shadow Distance', 80))).toBe(3)
    expect(currentPreset(withValue(medium, 'Landscape Distance', 2000))).toBe(3)
  })
})
