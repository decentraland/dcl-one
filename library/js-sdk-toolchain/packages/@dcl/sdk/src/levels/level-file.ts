import type { ComponentDefinition, Entity, IEngine, LastWriteWinElementSetComponentDefinition } from '@dcl/ecs'
import {
  NetworkEntity as _NetworkEntity,
  SyncComponents as _SyncComponents,
  Transform as _Transform
} from '@dcl/ecs'

type AnyComponent = LastWriteWinElementSetComponentDefinition<unknown>

/** The part that holds all the others. Where it stands is each copy's own. */
export const TOP_PART = 512
export const SCRIPT_COMPONENT = 'asset-packs::Script'

const FORMAT = 1

export type Part = {
  part: number
  /** Undefined for the top. */
  parent: number | undefined
  /** Peers are told of its changes, or need it as the parent of one they are told of. */
  isShared: boolean
  /** Peers are told of its place, so they have to be told what it hangs from. */
  sharesTransform: boolean
}

export type LevelFile = {
  /** Each part after its parent. */
  parts: Part[]
  /** Scripts come first: they say what the methods that actions call take. */
  values: { component: AnyComponent; part: number; value: unknown }[]
}

type Json = { [key: string]: any }

/** Components of the editor, and those that the loader writes by itself. */
const isLeftOut = (name: string) =>
  name.startsWith('inspector::') ||
  name === 'composite::root' ||
  name === 'asset-packs::ActionTypes' ||
  name === _NetworkEntity.componentName

export function readLevelFile(engine: IEngine, text: string): LevelFile {
  const file: Json = JSON.parse(text)
  if (file.format > FORMAT) throw new Error('it was made with a newer Creator Hub')

  const values: LevelFile['values'] = []
  const parents = new Map<number, number>()
  const synced = new Map<number, number[]>()
  for (const { name, data } of file.composite.components as { name: string; data: Json }[]) {
    if (isLeftOut(name)) continue
    const component = engine.getComponentOrNull(name) as (AnyComponent & ComponentDefinition<unknown>) | null
    if (!component) {
      console.error(`The component ${name} of a level is not in this scene`)
      continue
    }
    for (const [key, { json }] of Object.entries(data)) {
      const part = Number(key)
      // The root holds what belongs to the editor's tab for the level.
      if (part < TOP_PART) continue
      if (component.componentId === _Transform.componentId) parents.set(part, json.parent)
      if (component.componentId === _SyncComponents.componentId) synced.set(part, json.componentIds)
      values.push({ component, part, value: json })
    }
  }
  values.sort(
    (a, b) =>
      Number(b.component.componentName === SCRIPT_COMPONENT) - Number(a.component.componentName === SCRIPT_COMPONENT)
  )

  const children = new Map<number, number[]>()
  for (const part of new Set([TOP_PART, ...values.map((value) => value.part)])) {
    if (part === TOP_PART) continue
    const parent = parents.get(part) ?? TOP_PART
    children.set(parent, [...(children.get(parent) ?? []), part])
  }
  const sharesTransform = (part: number) => !!synced.get(part)?.includes(_Transform.componentId)
  const parts: Part[] = []
  const queue: [number, number | undefined][] = [[TOP_PART, undefined]]
  for (const [part, parent] of queue) {
    const below = children.get(part) ?? []
    parts.push({
      part,
      parent,
      isShared: synced.has(part) || below.some(sharesTransform),
      sharesTransform: sharesTransform(part)
    })
    for (const child of below) queue.push([child, part])
  }
  return { parts, values }
}

/** A value of the engine's own, that no other copy has. */
export const copyValue = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

export type { AnyComponent, Entity }
