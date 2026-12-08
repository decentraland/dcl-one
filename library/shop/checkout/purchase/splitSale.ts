import type { Hex } from "viem";

export interface SplitSale {
  buyer: string
  chainId: number
  manager: string
  creditId: string
  creditWei: string
  gapWei: string
  /**
   * The credit's value in wei where it isn't the signed cap `creditWei`. A split's credit is exactly its cap.
   */
  creditValueWei?: string
  target: string
  selector: Hex
  callData: Hex
  /**
   * The identity of what was dispatched (`splitEnvelope` of its exact bytes): only a revert of these very bytes is this sale's.
   */
  envelope?: Hex
  hold?: { line: string; attempt: string }
  creditExpiresAt?: number
}

export function isSplitSale(v: unknown): v is SplitSale {
  if (!v || typeof v !== 'object') return false
  const s = v as Record<string, unknown>
  const hex = (x: unknown): boolean => typeof x === 'string' && /^0x[0-9a-fA-F]*$/.test(x)
  const digits = (x: unknown): boolean => typeof x === 'string' && /^\d+$/.test(x)
  return (
    hex(s.buyer) &&
    typeof s.chainId === 'number' &&
    Number.isSafeInteger(s.chainId) &&
    hex(s.manager) &&
    typeof s.creditId === 'string' &&
    s.creditId.length > 0 &&
    digits(s.creditWei) &&
    digits(s.gapWei) &&
    (s.creditValueWei === undefined || digits(s.creditValueWei)) &&
    hex(s.target) &&
    hex(s.selector) &&
    hex(s.callData) &&
    (s.envelope === undefined || (typeof s.envelope === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s.envelope))) &&
    (s.hold === undefined ||
      (typeof s.hold === 'object' && s.hold !== null && typeof (s.hold as Record<string, unknown>).line === 'string' && typeof (s.hold as Record<string, unknown>).attempt === 'string')) &&
    (s.creditExpiresAt === undefined || (typeof s.creditExpiresAt === 'number' && Number.isSafeInteger(s.creditExpiresAt)))
  )
}
