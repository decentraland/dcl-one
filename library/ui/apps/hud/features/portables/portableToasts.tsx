import { showToast } from '../../design'
import type { PortableInfo, PortableState } from '@explorer-core/engine/generated'

const NOTICE: Partial<Record<PortableState, string>> = {
  running: 'is running',
  blocked: 'is paused in this scene',
  stopped: 'stopped',
  failed: 'failed to run'
}

export function portableKey(p: PortableInfo): string {
  return `${p.kind}:${p.pid}`
}

export function toastPortableChanges(before: ReadonlyMap<string, PortableState>, list: PortableInfo[]): void {
  for (const p of list) {
    if (before.get(portableKey(p)) === p.state) continue
    const notice = NOTICE[p.state]
    if (notice == null) continue
    showToast(
      <>
        <b>{p.name}</b> {notice}
      </>
    )
  }
}
