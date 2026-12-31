/**
 * Loads and unloads the levels of a scene while it plays.
 *
 * A level is made once in the Creator Hub, and can be put in the scene as many times as needed.
 * @example
 * ```ts
 * import { levels } from '@dcl/sdk/levels'
 *
 * const level = levels.slot('level', { initial: 'Tower' })
 * level.load('Cave')
 *
 * const enemy = levels.spawn('Enemy', { position: { x: 8, y: 0, z: 8 } })
 * enemy.unload()
 * ```
 *
 * @module Levels
 *
 */
import { getLoader } from './current'
import type { LevelSlot, SlotOptions, SpawnedLevel, SpawnOptions } from './loader'

export type { LevelPlacement, LevelSlot, SlotOptions, SpawnedLevel, SpawnOptions } from './loader'

/** @public */
export type Levels = {
  /**
   * A place that has one level at a time, the same for every player. Call it from the code that
   * every player runs, such as `main()`. The same name gives the same place.
   *
   * @param name - tells this place from the others of the scene, or of the level whose script asks
   * @param options - the level to start with, where it stands, and `shared: false` for a place
   * where each player loads their own
   */
  slot(name: string, options?: SlotOptions): LevelSlot
  /**
   * Makes a copy of a level, which every player sees unless `shared` is false. Each call makes
   * one: in code that every player runs, each player makes their own.
   *
   * @param name - the name of the level
   * @param options - where it stands, and who sees it
   */
  spawn(name: string, options?: SpawnOptions): SpawnedLevel
}

/** @public */
export const levels: Levels = {
  slot: (name, options) => getLoader().slot(name, options),
  spawn: (name, options) => getLoader().spawn(name, options)
}
