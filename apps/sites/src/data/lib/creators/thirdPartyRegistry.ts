import { ContractName, getContract } from './chain/contracts'
import { compactSignatureToSignature, parseCompactSignature, parseSignature, size, zeroHash, type Hex } from 'viem'
import { readContract, type ContractCall } from './auth'
import type { SlotsCheque } from './builder'
import { contractsFromRawMetadata, toRawMetadata, type LinkedContract, type ThirdParty } from './thirdParty'

export function getThirdPartyRegistry(chainId: number) {
  return getContract(ContractName.ThirdPartyRegistry, chainId)
}

// What the registry stores as the third party's resolver; legacy always sends this placeholder.
const DISABLED_RESOLVER = 'Disabled'

export function buildAddThirdPartyCall(
  chainId: number,
  thirdParty: Pick<ThirdParty, 'id' | 'name' | 'description' | 'contracts' | 'managers' | 'isProgrammatic'>,
  slots: number,
  maxPriceWei: bigint
): ContractCall {
  return {
    contract: getThirdPartyRegistry(chainId),
    method: 'addThirdParties',
    args: [
      [
        [
          thirdParty.id,
          toRawMetadata(thirdParty),
          DISABLED_RESOLVER,
          thirdParty.managers,
          thirdParty.managers.map(() => true),
          String(slots)
        ]
      ],
      [thirdParty.isProgrammatic],
      [maxPriceWei.toString()]
    ]
  }
}

/** Rewrites a third party's metadata (name, description, linked contracts); empty resolver, managers and slots are left as they are. */
export function buildUpdateThirdPartyCall(
  chainId: number,
  thirdParty: Pick<ThirdParty, 'id' | 'name' | 'description' | 'contracts'>
): ContractCall {
  return {
    contract: getThirdPartyRegistry(chainId),
    method: 'updateThirdParties',
    args: [[[thirdParty.id, toRawMetadata(thirdParty), '', [], [], '0']]]
  }
}

export function buildBuyItemSlotsCall(
  chainId: number,
  thirdPartyId: string,
  qty: number,
  maxPriceWei: bigint
): ContractCall {
  return {
    contract: getThirdPartyRegistry(chainId),
    method: 'buyItemSlots',
    args: [thirdPartyId, String(qty), maxPriceWei.toString()]
  }
}

export type ChequeSlot = [string, string, string, string, number]

export function toChequeSlot(cheque: SlotsCheque): ChequeSlot {
  const signature = cheque.signature as Hex
  // A 64-byte EIP-2098 signature packs the recovery bit into `s`; the registry needs it split out.
  const { r, s, yParity } =
    size(signature) === 64 ? compactSignatureToSignature(parseCompactSignature(signature)) : parseSignature(signature)
  if (yParity === undefined) throw new Error('The cheque signature has no recovery id')
  // The registry takes the legacy 27/28 recovery id, whichever form the wallet answered.
  return [String(cheque.qty), cheque.salt, r, s, 27 + yParity]
}

export function buildReviewThirdPartyWithRootCall(
  chainId: number,
  thirdPartyId: string,
  root: string,
  slots: ChequeSlot[]
): ContractCall {
  return {
    contract: getThirdPartyRegistry(chainId),
    method: 'reviewThirdPartyWithRoot',
    args: [thirdPartyId, root, slots]
  }
}

export function buildReviewThirdPartyCall(chainId: number, thirdPartyId: string, value: boolean): ContractCall {
  return {
    contract: getThirdPartyRegistry(chainId),
    method: 'reviewThirdParties',
    args: [[[thirdPartyId, value, []]]]
  }
}

export type RegisteredThirdParty = {
  registered: boolean
  maxItems: number
  consumedSlots: number
  root: string
}

const EMPTY_ROOT = zeroHash

type ThirdPartyRecord = { registered: bigint; maxItems: bigint; consumedSlots: bigint; root: string; metadata: string }

type ThirdPartyOutputs = readonly [
  isApproved: boolean,
  root: string,
  maxItems: bigint,
  consumedSlots: bigint,
  registered: bigint,
  metadata: string,
  resolver: string
]

async function readThirdPartyRecord(chainId: number, thirdPartyId: string): Promise<ThirdPartyRecord> {
  const [, root, maxItems, consumedSlots, registered, metadata] = await readContract<ThirdPartyOutputs>(
    getThirdPartyRegistry(chainId),
    'thirdParties',
    [thirdPartyId]
  )
  return { registered, maxItems, consumedSlots, root, metadata }
}

export async function fetchRegisteredThirdParty(chainId: number, thirdPartyId: string): Promise<RegisteredThirdParty> {
  const record = await readThirdPartyRecord(chainId, thirdPartyId)
  return {
    registered: record.registered !== 0n,
    maxItems: Number(record.maxItems),
    consumedSlots: Number(record.consumedSlots),
    root: record.root === EMPTY_ROOT ? '' : record.root
  }
}

/** The contracts the registry itself lists for the third party right now, ahead of the registry index. */
export async function fetchRegisteredContracts(chainId: number, thirdPartyId: string): Promise<LinkedContract[]> {
  const record = await readThirdPartyRecord(chainId, thirdPartyId)
  return contractsFromRawMetadata(record.metadata)
}

export type ThirdPartyPrice = {
  itemSlotUsdWei: bigint
  itemSlotManaWei: bigint
  programmaticMinSlots: number
  usdPerManaWei: bigint
}

export async function fetchThirdPartyPrice(chainId: number): Promise<ThirdPartyPrice> {
  const registry = getThirdPartyRegistry(chainId)
  const oracle = getContract(ContractName.ChainlinkOracle, chainId)
  const [slotPrice, minSlots, rate] = await Promise.all([
    readContract<bigint>(registry, 'itemSlotPrice'),
    readContract<bigint>(registry, 'programmaticBasePurchasedSlots'),
    readContract<bigint>(oracle, 'getRate')
  ])
  return {
    itemSlotUsdWei: slotPrice,
    itemSlotManaWei: usdToMana(slotPrice, rate),
    programmaticMinSlots: Number(minSlots),
    usdPerManaWei: rate
  }
}

const ONE = 10n ** 18n

export function usdToMana(usdWei: bigint, usdPerManaWei: bigint): bigint {
  if (usdPerManaWei === 0n) return 0n
  return (usdWei * ONE) / usdPerManaWei
}
