import { ContractName, getContract } from './chain/contracts'
import { readContract, type ContractCall } from './auth'

export function getManaContract(chainId: number) {
  return getContract(ContractName.MANAToken, chainId)
}

export async function fetchManaBalance(address: string, chainId: number): Promise<bigint> {
  return readContract<bigint>(getManaContract(chainId), 'balanceOf', [address])
}

export async function fetchManaAllowance(owner: string, spender: string, chainId: number): Promise<bigint> {
  return readContract<bigint>(getManaContract(chainId), 'allowance', [owner, spender])
}

/** ERC20 approve for `spender`, up to `amountWei` (fee plus drift headroom). Never unlimited, so the allowance cannot outlive the publish. */
export function buildManaApproveCall(chainId: number, spender: string, amountWei: bigint): ContractCall {
  if (amountWei <= 0n) throw new Error('MANA approval amount must be positive')
  return { contract: getManaContract(chainId), method: 'approve', args: [spender, amountWei.toString()] }
}
