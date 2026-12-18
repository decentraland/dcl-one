export { EnvVar } from './env-var'
export {
  Storage,
  IStorage,
  ISceneStorage,
  IPlayerStorage,
  GetOptions,
  GetValuesOptions,
  GetValuesResult,
  SetOptions,
  StorageOptions
} from './storage'

import { engine } from '@dcl/ecs'
import { onServerClosing } from '../network'
import { Storage } from './storage'
import { assertIsServer } from './utils'
import { scheduleCheckpoints, type CheckpointOptions } from './checkpoint'

export type { CheckpointOptions } from './checkpoint'

/** Register once on the authoritative server after initialization. */
export function enableServerCheckpoints<T = unknown>(options: CheckpointOptions<T>) {
  assertIsServer('enableServerCheckpoints')
  return scheduleCheckpoints(engine, Storage, onServerClosing, options)
}
