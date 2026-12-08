import { CurationStatus } from './collections'
import type { Item } from './items'
import type { ItemCuration } from './linkedItemStatus'

export type PushLinkedFailure = { item: Item; message: string }

export type PushLinkedResult = { pushed: Item[]; failed: PushLinkedFailure[] }

export type PushLinkedDeps = {
  pushItemCuration: (itemId: string) => Promise<ItemCuration>
  updateItemCuration: (itemId: string, status: 'pending') => Promise<ItemCuration>
}

export const DEFAULT_PUSH_CONCURRENCY = 3

function toMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'Push failed'
}

async function runPool(tasks: Array<() => Promise<void>>, concurrency: number): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++]
      await task()
    }
  }
  const workers = Math.max(1, Math.min(concurrency, tasks.length))
  await Promise.all(Array.from({ length: workers }, worker))
}

export async function pushLinkedChanges(
  items: Item[],
  curations: Map<string, ItemCuration>,
  deps: PushLinkedDeps,
  onProgress?: (done: number, total: number) => void,
  concurrency = DEFAULT_PUSH_CONCURRENCY
): Promise<PushLinkedResult> {
  const failures: Array<string | undefined> = new Array<string | undefined>(items.length)
  let done = 0
  const tasks = items.map((item, index) => async () => {
    try {
      if (curations.get(item.id)?.status === CurationStatus.PENDING) {
        await deps.updateItemCuration(item.id, 'pending')
      } else {
        await deps.pushItemCuration(item.id)
      }
    } catch (error) {
      failures[index] = toMessage(error)
    }
    done++
    onProgress?.(done, items.length)
  })
  await runPool(tasks, concurrency)

  const result: PushLinkedResult = { pushed: [], failed: [] }
  items.forEach((item, index) => {
    const message = failures[index]
    if (message === undefined) result.pushed.push(item)
    else result.failed.push({ item, message })
  })
  return result
}
