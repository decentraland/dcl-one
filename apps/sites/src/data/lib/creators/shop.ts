import { config } from './config'

export function shopItemUrl(contractAddress: string, itemId: string): string {
  return `${config.get('SHOP_URL')}/item/${encodeURIComponent(contractAddress)}/${encodeURIComponent(itemId)}`
}

export function shopCollectionUrl(contractAddress: string): string {
  return `${config.get('SHOP_URL')}/collection/${encodeURIComponent(contractAddress)}`
}

export function shopCreatorUrl(address: string): string {
  return `${config.get('SHOP_URL')}/items/creator/${encodeURIComponent(address.toLowerCase())}`
}
