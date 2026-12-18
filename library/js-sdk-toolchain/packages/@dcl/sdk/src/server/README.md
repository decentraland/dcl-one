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
