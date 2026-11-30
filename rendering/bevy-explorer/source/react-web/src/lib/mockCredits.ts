// The mock HUD's Credits (?mock=1): a fixed balance, so the surfaces that show it can be seen without a shell.
import type { HostCredits } from '@explorer-core/hostContract'

export const mockCredits: HostCredits = {
  balance: async () => 1250,
  onChange: () => () => undefined
}
