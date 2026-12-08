import { shellRequest } from '@explorer-core/lib/shell'
import { SHOP_METHODS, SHOP_PROTOCOL, type ShopBalance, type ShopBalanceParams, type ShopManaBalance } from './shopProtocol'

const BALANCE_TIMEOUT_MS = 15_000

/**
 * The shell's Credits (`mana: false`, so it never waits on the chain): null without an account; throws on a shell failure or
 * another protocol version.
 */
export async function readBalance(): Promise<ShopBalance | null> {
  const params: ShopBalanceParams = { mana: false }
  const answer = await shellRequest<ShopBalance | null>(SHOP_METHODS.balance, params, BALANCE_TIMEOUT_MS)
  if (answer != null && answer.v !== SHOP_PROTOCOL) throw new Error('the shell answered shop protocol ' + String(answer.v))
  return answer
}

/**
 * The MANA the Shop's header shows (`mana: true`): null without an account; throws as readBalance does.
 */
export async function readManaBalance(): Promise<ShopManaBalance | null> {
  const params: ShopBalanceParams = { mana: true }
  const answer = await shellRequest<ShopManaBalance | null>(SHOP_METHODS.balance, params, BALANCE_TIMEOUT_MS)
  if (answer != null && answer.v !== SHOP_PROTOCOL) throw new Error('the shell answered shop protocol ' + String(answer.v))
  return answer
}
