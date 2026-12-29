// The email account's sender as the site runs it: this build's Ethereum chain, the browser's records and Web Locks, the
// account's wallet (thirdweb or Magic, `wallets.ts`), held to the one each purchase or offer was confirmed with
// (`walletHeld`), and its signer of offers and listings. Loaded
// only when a purchase sends or one of those is signed (`routes/shop/host.tsx`).
import { REMOTE_FLAG, remoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { landChainId } from "@/data/lib/shop/land-chain";
import type { EthereumChainId, EthereumPurchaseIntent } from "@shop/market/lib/sendIntent";
import type { SigningIntent } from "@shop/market/lib/signingIntent";
import { ethereumWalletNow, walletHeld } from "./capability";
import { actionTrades } from "./actions";
import { signWithInAppSession } from "@/data/lib/auth/typed-data";
import { webSendLock } from "./lock";
import { magicSignTypedData, magicSigner } from "./magic";
import { createOfferSigner } from "./offerSigner";
import { pageRecords } from "./records";
import { createEthereumSender } from "./sender";
import { thirdwebSigner } from "./thirdweb";
import { createOfferSign, createWalletSigner } from "./wallets";

const buildChainId = () => landChainId() as EthereumChainId;

/** Whether the switch a sale or a rental listing needs beside the wallet's own is on, as this page last read it; anything else needs none. */
export function tradingAllowed(confirmed: object): boolean {
  const { kind, venue } = confirmed as { kind?: SigningIntent["kind"] | EthereumPurchaseIntent["kind"]; venue?: EthereumPurchaseIntent["venue"] };
  const sells = kind === "listing" || kind === "rentalListing" || (venue?.kind === "action" && actionTrades(venue.action));
  return !sells || remoteFlag(REMOTE_FLAG.emailTrading);
}

const held = (confirmed: object, account: string) => tradingAllowed(confirmed) && walletHeld(confirmed, account);

export const defaultEthereumSend = createEthereumSender({
  buildChainId,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lock: webSendLock,
  records: pageRecords,
  signer: createWalletSigner({ wallet: ethereumWalletNow, thirdweb: thirdwebSigner, magic: magicSigner }),
  held,
});

export const defaultEthereumOffer = createOfferSigner({
  buildChainId,
  held,
  sign: createOfferSign({
    wallet: ethereumWalletNow,
    buildChainId,
    thirdweb: (typedData, account) => signWithInAppSession(typedData as Parameters<typeof signWithInAppSession>[0], account),
    magic: magicSignTypedData,
  }),
});
