// The in-app wallet's sender as the site runs it: this build's Ethereum chain, the browser's records and Web Locks, the
// thirdweb signer and the capability read at each step, and its signer of offers. Loaded only when a purchase sends or an
// offer is signed (`routes/shop/host.tsx`).
import { landChainId } from "@/data/lib/shop/land-chain";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { ethereumByEmailNow } from "./capability";
import { signWithInAppSession } from "@/data/lib/auth/typed-data";
import { webSendLock } from "./lock";
import { createOfferSigner } from "./offerSigner";
import { pageRecords } from "./records";
import { createEthereumSender } from "./sender";
import { thirdwebSigner } from "./thirdweb";

export const defaultEthereumSend = createEthereumSender({
  buildChainId: () => landChainId() as EthereumChainId,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lock: webSendLock,
  records: pageRecords,
  signer: thirdwebSigner,
  capable: ethereumByEmailNow,
});

export const defaultEthereumOffer = createOfferSigner({
  buildChainId: () => landChainId() as EthereumChainId,
  capable: ethereumByEmailNow,
  sign: async (typedData, account) => signWithInAppSession(typedData as Parameters<typeof signWithInAppSession>[0], account),
});
