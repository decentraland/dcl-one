// The email account's sender as the site runs it: this build's Ethereum chain, the browser's records and Web Locks, the
// account's wallet (thirdweb or Magic, `wallets.ts`), held to the one each purchase or offer was confirmed with
// (`walletHeld`), and its signer of offers. Loaded
// only when a purchase sends or an offer is signed (`routes/shop/host.tsx`).
import { landChainId } from "@/data/lib/shop/land-chain";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { ethereumWalletNow, walletHeld } from "./capability";
import { signWithInAppSession } from "@/data/lib/auth/typed-data";
import { webSendLock } from "./lock";
import { magicSignTypedData, magicSigner } from "./magic";
import { createOfferSigner } from "./offerSigner";
import { pageRecords } from "./records";
import { createEthereumSender } from "./sender";
import { thirdwebSigner } from "./thirdweb";
import { createOfferSign, createWalletSigner } from "./wallets";

const buildChainId = () => landChainId() as EthereumChainId;

export const defaultEthereumSend = createEthereumSender({
  buildChainId,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lock: webSendLock,
  records: pageRecords,
  signer: createWalletSigner({ wallet: ethereumWalletNow, thirdweb: thirdwebSigner, magic: magicSigner }),
  held: walletHeld,
});

export const defaultEthereumOffer = createOfferSigner({
  buildChainId,
  held: walletHeld,
  sign: createOfferSign({
    wallet: ethereumWalletNow,
    buildChainId,
    thirdweb: (typedData, account) => signWithInAppSession(typedData as Parameters<typeof signWithInAppSession>[0], account),
    magic: magicSignTypedData,
  }),
});
