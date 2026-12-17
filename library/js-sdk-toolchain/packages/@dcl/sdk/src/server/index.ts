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

import { recover, type RecoveryOptions } from './restore'
export type { RecoveryOptions } from './restore'

/** Call at server startup after defining component schemas and before starting gameplay. */
export function startServerRecovery<T = unknown>(options: RecoveryOptions<T>) {
  assertIsServer('startServerRecovery')
  return recover(engine, Storage, onServerClosing, options)
}
