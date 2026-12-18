## Server checkpoints

Register once on the authoritative server after creating the game state.

```ts
import { enableServerCheckpoints } from '@dcl/sdk/server'

const checkpoints = enableServerCheckpoints({
  key: 'arena-deployment7-room1-v1',
  intervalSeconds: 30,
  capture: () => ({ round, remainingSeconds }),
  onError: error => console.error('Save failed', error)
})
```

Choose a stable key unique to the deployment, room and schema. Use one active writer per key.
The SDK saves at the graceful closing notice. Pause game mutations at that point.
Periodic saves limit losses on a crash. Use `await checkpoints.save()` for an explicit
save and `checkpoints.stop()` to remove the schedule.

The checkpoint includes network entities and their snapshot-eligible last-write-wins
components, plus the optional JSON returned by capture. Local entities, transient events,
open connections, closures and timers require application-specific handling.
Storage is scene-scoped. Keep the complete encoded value under 512 KiB including metadata
and hexadecimal component bytes. A failed write can leave the previous checkpoint in place.
The shutdown deadline does not wait for storage. Save critical transactions independently.

## Restoring a room on startup

Call `startServerRecovery` once in the server branch of scene startup. It includes the
checkpoint schedule, so omit the separate call to `enableServerCheckpoints`. Define
all component schemas first. Create the initial network entities only in `initialize`.

```ts
import { isServer } from '@dcl/sdk/network'
import { startServerRecovery } from '@dcl/sdk/server'

export async function main() {
  if (!isServer()) return

  await startServerRecovery({
    key: 'arena-deployment7-room1-v1',
    intervalSeconds: 30,
    capture: () => ({ round, remainingSeconds }),
    initialize: () => createFirstRound(),
    restore: (game, entities) => {
      if (!game) throw new Error('Missing round data')
      round = game.round
      remainingSeconds = game.remainingSeconds
      bindRoundSystems(entities)
    }
  })

  startGameplay()
}
```

The server reads the key with the cache bypassed. Only a confirmed missing key starts
a new game. The SDK decodes the component schemas, recreates network entities and maps
saved local IDs to the new entities. Network identities survive, and Transform parents
within the snapshot follow the mapping. External parents fall back to the root.
Use the mapping in `restore` for custom references, timers and game systems.
Validate the game payload before using it. Change the key for incompatible schemas.

While recovery runs, the transport polls for shutdown but discards gameplay packets and
withholds heartbeats and state replies. Clients retry state requests. A failed read,
decode or initialization rejects startup and leaves the server unavailable. Restart
the process after correcting the error. No checkpoint schedule runs on failure.
