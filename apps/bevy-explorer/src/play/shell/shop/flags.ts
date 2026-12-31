// The rollout flags this shell decides with (MANA in the in-world Shop, Credits and MANA together, a NAME with Ethereum
// MANA), held as this page's flags (`remoteFlag`): this site's reading of them (/internal/feature-flags), as the web Shop
// and the in-world Shop read them, never the feature-flags service, which refuses some of /play's origins. A read that
// fails throws and leaves them as they were: off until one has answered.

import { primeRemoteFlags } from '@dcl/one-ui/apps/shop/remote-flags'
import { readDappsFlags } from '../../../../../sites/src/data/lib/feature-flags.browser'

const FLAGS_TIMEOUT_MS = 3000

/** Reads the flags and holds them as this page's, with their variants (an address list, for one). */
export async function primeShellFlags(): Promise<void> {
  const { flags, variants } = await readDappsFlags(AbortSignal.timeout(FLAGS_TIMEOUT_MS))
  primeRemoteFlags(flags, variants)
}
