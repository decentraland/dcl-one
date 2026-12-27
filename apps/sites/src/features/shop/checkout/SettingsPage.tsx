// from: marketplace@3bf3662f:webapp/src/components/SettingsPage/{SettingsPage.tsx,SettingsPage.css},
//       webapp/src/components/SettingsPage/Authorization/{Authorization.tsx,Authorization.css},
//       webapp/src/components/SignInPage (the signed-out redirect target, drawn by ../seller/pages/SellerSignIn),
//       webapp/src/modules/translation/locales/en.json (settings_page.*, authorization.authorize, networks.*),
//       webapp/src/modules/vendor/decentraland/contracts.ts (which Bids/Rentals/Marketplace each row names);
//       decentraland-transactions@0556256:src/contracts/{bid,bidV2,rentals}.ts (their addresses);
//       shop@2d3bf62:app/src/App.tsx MarketplaceSettingsRedirect (/authorizations sends here);
//       shop@94584a5c:app/src/lib/authorizations.ts.
//       Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd. /shop/authorizations aliases here.
import accessibility from "../ShopAccessibility.module.css";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import { signedInAs } from "@/data/lib/auth/typed-data";
import { ThirdwebError } from "@/data/lib/auth/thirdweb";
import { WalletSignInEndedError } from "@/data/lib/auth/wallet";
import { createLimiter } from "@/data/lib/creators/limiter";

import { Button, CopyFeedback, GeneralCheck, GeneralCopy, ProfilePic, ShopFlowBanner as FlowBanner, Spinner, Switch } from "@dcl/one-ui";
import { shortAddress } from "@shop/model/address";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { CHAIN, chainLabel, type ChainId } from "@shop/model/chain";
import { useMarketplace } from "@dcl/one-ui/apps/shop/capabilities";
import { MarketSignIn } from "../seller/pages/SellerSignIn";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { ethereumChainId, settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { chainContracts, replacedCreditsManagers } from "@/data/lib/shop/checkout/chain/contracts";
import {
  AuthorizationKind,
  getAuthorizationStatus,
  getManaSpendingAuthorization,
  setAuthorization,
  type ShopAuthorizationDescriptor,
} from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { isRevertedTxError } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { provedNotSent } from "@shop/checkout/chain/metatx";
import { friendlyError, isRejection, relayLimitText } from "@shop/checkout/lib/errors";
import { readPages } from "@shop/api/pages";
import { fetchSellerSales } from "@shop/market/sales";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { EnsureQueryClient, useShopServices } from "./services";
import "./settingspage.css";

/** `revokeOnly`: never granted from this page, listed only while the chain holds it, so it can be revoked. */
type Grant = ShopAuthorizationDescriptor & { spenderName: string; tokenName: string; revokeOnly?: boolean };

const BIDS: Partial<Record<number, string>> = {
  [CHAIN.ETHEREUM]: "0xe479dfd9664c693b2e2992300930b00bfde08233",
  [CHAIN.SEPOLIA]: "0x2c2835b95852fd975e087b3b25297322728792e2",
  [CHAIN.POLYGON]: "0xb96697fa4a3361ba35b774a42c58daccaad1b8e1",
  [CHAIN.AMOY]: "0x4b66eab79cc03a96fb6275cfcdf23c0db431606d",
};
const RENTALS: Partial<Record<number, string>> = {
  [CHAIN.ETHEREUM]: "0x3a1469499d0be105d4f77045ca403a5f6dc2f3f5",
  [CHAIN.SEPOLIA]: "0xe70db6319e9cee3f604909bdade58d1f5c1cf702",
};

const HELD_COLLECTIBLES_TO_SCAN = 1000;
/** An account of many collections asks the chain about each, for each marketplace: a few at a time. */
const oneCheck = createLimiter(10);
/** The account's own latest sales read for collections it no longer holds: listings that sold, and offers it accepted. */
const SALES_TO_SCAN = 1000;
const NO_GRANTS: Grant[] = [];

function mana(chainId: ChainId, spender: string, spenderName: string, section: string): Grant {
  return {
    ...getManaSpendingAuthorization(chainId, spender),
    id: `${section}:${chainId}:${spender.toLowerCase()}`,
    group: "buying",
    spenderName,
    tokenName: "MANA",
  };
}

/** The MANA approvals for buying. The marketplaces (resales, LAND orders) are listed only with the Marketplace on;
 * the collection store always. The credits managers are not here (`managerGrants`). */
function buyingGrants(eth: ChainId, pol: ChainId, marketplace: boolean): Grant[] {
  const e = chainContracts(eth);
  const p = chainContracts(pol);
  const out: Grant[] = [];
  if (marketplace) {
    if (e?.legacyMarketplace) out.push(mana(eth, e.legacyMarketplace.address, e.legacyMarketplace.label, "buying"));
    if (p?.legacyMarketplace) out.push(mana(pol, p.legacyMarketplace.address, p.legacyMarketplace.label, "buying"));
    for (const m of e?.offChainMarketplaces ?? []) out.push(mana(eth, m.address, m.label, "buying"));
    for (const m of p?.offChainMarketplaces ?? []) out.push(mana(pol, m.address, m.label, "buying"));
  }
  if (p?.collectionStore) out.push(mana(pol, p.collectionStore.address, p.collectionStore.label, "buying"));
  return out;
}

/**
 * Current and previous CreditsManagers are only listed for revocation. A purchase paying Credits and
 * MANA approves it exactly the MANA that purchase needs, and no standing allowance is left to it while its admin key is
 * a hot key. Each is listed only while the chain holds an allowance to it, so that allowance can be revoked.
 */
function managerGrants(pol: ChainId): Grant[] {
  const p = chainContracts(pol);
  const out: Grant[] = [];
  if (p?.creditsManager) out.push({ ...mana(pol, p.creditsManager.address, p.creditsManager.label, "buying"), revokeOnly: true });
  for (const replaced of replacedCreditsManagers(pol)) {
    out.push({ ...mana(pol, replaced.address, replaced.label, "buying"), revokeOnly: true });
  }
  return out;
}

/** The marketplaces' permission over each collection of `held`, on its chain: what selling one of its items asks for. */
function sellingGrants(held: { contract?: string; chainId?: number }[]): Grant[] {
  const seen = new Set<string>();
  const out: Grant[] = [];
  for (const { contract: address, chainId } of held) {
    const contract = address?.toLowerCase();
    if (!contract || typeof chainId !== "number" || seen.has(`${chainId}:${contract}`)) continue;
    seen.add(`${chainId}:${contract}`);
    for (const m of chainContracts(chainId)?.offChainMarketplaces ?? []) {
      out.push({
        id: `selling:${chainId}:${contract}:${m.address}`,
        group: "selling",
        kind: AuthorizationKind.Approval,
        contractAddress: contract,
        spenderAddress: m.address,
        chainId,
        spenderName: m.label,
        tokenName: shortAddress(contract),
      });
    }
  }
  return out;
}

/**
 * What an account may do with a permission here: `change` it (a web3 wallet), only `revoke` it through the relay (an email
 * account's permission to sell a Polygon collection, whatever the switch it sells behind says), or nothing.
 */
type Control = "change" | "revoke" | "none";

const SIGN_IN_AGAIN = "Sign in again to turn this off. It's still on.";

/** Whether a revocation that failed with `e` may still land. A confirmation that ended is read right before the relay is asked: nothing was handed over. One the network rejected may still land: its nonce isn't spent, or another one ran at it. */
const mayHaveLanded = (e: unknown, signed: boolean) => signed && !provedNotSent(e) && !(e instanceof ReviewEndedError);

/** Why an email account's permission wasn't turned off. `sent`: this press, or one before it, may have reached the relay. */
function revokeFailure(e: unknown, sent: boolean, signedIn: boolean): string {
  if (sent) return "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.";
  if (!signedIn) return SIGN_IN_AGAIN;
  return `${relayLimitText(e) ?? "We couldn't turn this off right now. Try again later."} It's still on.`;
}

function statusKey(auth: ShopAuthorizationDescriptor, account: string) {
  return ["shop-authorization", auth.id, account] as const;
}

function Authorization({ grant, account, control }: { grant: Grant; account: string; control: Control }) {
  const services = useShopServices();
  const wallet = useShopWallet();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; switchTo?: number } | null>(null);
  // Each change is the buyer's confirmation (`@shop/model/review`), ended when the page goes.
  const attempts = useReviewAttempts();
  /** A revocation of this page's whose outcome is unknown: it may still land, so no later failure says the permission is on. */
  const sent = useRef(false);
  const status = useQuery({
    queryKey: statusKey(grant, account),
    queryFn: () => getAuthorizationStatus(grant, account, undefined, services.reader),
    staleTime: 30_000,
  });
  const granted = status.data === true;
  const pending = busy || status.isLoading;

  /** An email account's: only ever off, only through the relay, and only under the sign-in that pressed it. */
  async function revoke() {
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: revokeFailure(null, sent.current, false) });
    setBusy(true);
    setError(null);
    const signedIn = signedInAs(account);
    let signed = false;
    let ended = false;
    try {
      await setAuthorization({
        auth: grant,
        active: false,
        provider: {
          async request(asked) {
            const answer = await provider.request(asked).catch((e: unknown) => {
              ended ||= e instanceof WalletSignInEndedError || (e instanceof ThirdwebError && e.status === 401);
              throw e;
            });
            signed ||= asked.method === "eth_signTypedData_v4";
            return answer;
          },
        },
        account,
        walletKind: "managed",
        relayOnly: true,
        reader: services.reader,
        relayerUrl: services.relayerUrl,
        fetchImpl: services.fetchImpl,
        review: liveWhile(attempts.begin(), signedIn),
      });
    } catch (e) {
      sent.current ||= mayHaveLanded(e, signed);
      // Rejected by the network, the chain says whether it is still on now; unread, that is unknown as for any other.
      const now = isRevertedTxError(e) ? await getAuthorizationStatus(grant, account, undefined, services.reader).catch(() => null) : null;
      // Off already, as when another one got there first: its row goes, with nothing to say.
      if (now === false) qc.setQueryData(statusKey(grant, account), false);
      else setError({ text: revokeFailure(e, sent.current && now !== true, now === true || (signedIn() && !ended)) });
    } finally {
      // Whatever the relay answered, the chain says whether it is still on: once it isn't, its row goes.
      if (signed) await qc.invalidateQueries({ queryKey: ["shop-authorization", grant.id] });
      setBusy(false);
    }
  }

  async function change(active: boolean) {
    if (control === "revoke") return active ? undefined : revoke();
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider || (active && grant.revokeOnly)) return;
    setBusy(true);
    setError(null);
    try {
      await setAuthorization({
        auth: grant,
        active,
        provider,
        account,
        walletKind: wallet.host?.walletKind ?? null,
        reader: services.reader,
        relayerUrl: services.relayerUrl,
        fetchImpl: services.fetchImpl,
        review: attempts.begin(),
      });
      await qc.invalidateQueries({ queryKey: ["shop-authorization", grant.id] });
    } catch (e) {
      if (isWrongNetworkError(e)) setError({ text: `Switch your wallet to ${chainLabel(e.required)} to change this.`, switchTo: e.required });
      else setError({ text: isRejection(e) ? "You declined it in your wallet." : friendlyError(e, "That didn't go through. Try again.") });
    } finally {
      setBusy(false);
    }
  }

  const href = explorerAddressUrl(grant.chainId, grant.spenderAddress);
  const network = chainLabel(grant.chainId);
  return (
    <div className="shop-settings-auth" data-testid="authorization" data-granted={granted || undefined} data-pending={pending || undefined}>
      <div className="shop-settings-auth__field">
        {pending ? (
          <span className="shop-settings-auth__loader" title={busy ? "Transaction pending" : undefined}>
            <Spinner variant="light" size={16} aria-hidden />
          </span>
        ) : (
          <Switch
            label={`${grant.tokenName} for ${grant.spenderName} on ${network}`}
            labelHidden
            checked={granted}
            disabled={control === "none" || status.isError || ((grant.revokeOnly || control === "revoke") && !granted)}
            onCheckedChange={(active) => void change(active)}
          />
        )}
        <span className="shop-settings-auth__label">{grant.tokenName}</span>
        <span className={accessibility.visuallyHidden} role="status">
          {status.isLoading ? "Checking" : status.isError ? "Unknown" : busy ? (control === "revoke" ? "Turning off" : "Confirm in your wallet") : granted ? "Authorized" : "Not authorized"}
        </span>
      </div>
      <div className="shop-settings-auth__description">
        Authorize the{" "}
        {href ? (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {grant.spenderName}
          </a>
        ) : (
          grant.spenderName
        )}{" "}
        contract to operate {grant.tokenName} on your behalf on {network}
        {grant.revokeOnly ? (
          <span> Purchases with Credits and MANA approve it only what each one needs, so this allowance can be revoked.</span>
        ) : null}
        {control === "revoke" ? <span>. If you turn this off, your items on sale in this collection can&apos;t be bought, but their listings aren&apos;t removed. If you sell from this collection again, they can be bought again at those prices.</span> : null}
      </div>
      {error ? (
        <div className="shop-settings-auth__error" role="alert">
          {error.text}{" "}
          {error.switchTo ? (
            <Button variant="secondary" size="sm" onClick={() => void wallet.switchTo(error.switchTo!)} disabled={wallet.pendingChainId != null}>
              Switch to {chainLabel(error.switchTo)}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Group({ label, grants, account, controlOf }: { label: string; grants: Grant[]; account: string; controlOf: (grant: Grant) => Control }) {
  return (
    <div className="shop-settings__checks" role="group" aria-label={label}>
      <span className="shop-settings__group">{label}</span>
      {grants.map((g) => (
        <Authorization key={`${account}:${g.id}`} grant={g} account={account} control={controlOf(g)} />
      ))}
    </div>
  );
}

function SettingsScreen() {
  const services = useShopServices();
  const wallet = useShopWallet();
  const account = wallet.account;
  const selfCustody = showsWalletConfirmations(wallet.host?.walletKind ?? null);
  const eth = ethereumChainId();
  const pol = settlementChainId();
  const managed = wallet.host?.walletKind === "managed";
  const controlOf = (grant: Grant): Control => (selfCustody ? "change" : managed && grant.group === "selling" && grant.chainId === pol ? "revoke" : "none");
  // Bidding, renting, selling and the marketplaces' buying approvals are the Marketplace's (market/access.tsx), granted
  // here by a web3 wallet: a web2 account's Polygon bid approves its MANA in the bid itself, and it has no Ethereum ones.
  const marketplace = useMarketplace("web3");

  const buying = useMemo(() => buyingGrants(eth, pol, marketplace), [eth, pol, marketplace]);
  const allBidding = useMemo(() => [...(BIDS[eth] ? [mana(eth, BIDS[eth]!, "Bids", "bidding")] : []), ...(BIDS[pol] ? [mana(pol, BIDS[pol]!, "Bids", "bidding")] : [])], [eth, pol]);
  const allRenting = useMemo(() => (RENTALS[eth] ? [mana(eth, RENTALS[eth]!, "Rentals", "renting")] : []), [eth]);
  const bidding = marketplace ? allBidding : NO_GRANTS;
  const renting = marketplace ? allRenting : NO_GRANTS;
  // Without the Marketplace its approvals are not offered, but one already granted is listed so it can be revoked (as
  // the credits managers are): only those whose allowance the chain still holds.
  const dormant = useMemo(() => {
    if (marketplace) return NO_GRANTS;
    const shops = new Set(buyingGrants(eth, pol, false).map((g) => g.id));
    return [...buyingGrants(eth, pol, true).filter((g) => !shops.has(g.id)), ...allBidding, ...allRenting];
  }, [marketplace, eth, pol, allBidding, allRenting]);
  const dormantStatus = useQueries({
    queries: dormant.map((g) => ({
      queryKey: statusKey(g, account ?? ""),
      queryFn: () => getAuthorizationStatus(g, account!, undefined, services.reader),
      staleTime: 30_000,
      enabled: !!account,
    })),
  });
  const revocable = dormant.filter((_, i) => dormantStatus[i]?.data === true);
  const managers = useMemo(() => managerGrants(pol), [pol]);
  const managerStatus = useQueries({
    queries: managers.map((g) => ({
      queryKey: statusKey(g, account ?? ""),
      queryFn: () => getAuthorizationStatus(g, account!, undefined, services.reader),
      staleTime: 30_000,
      enabled: !!account,
    })),
  });
  const grantedManagers = managers.filter((_, i) => managerStatus[i]?.data === true);

  const held = useQuery({
    queryKey: ["shop-held-collections", account],
    // Read with or without the Marketplace: a selling approval granted before is the broadest this page lists, and
    // it must stay revocable (below, under the Marketplace's own group while it is off).
    enabled: !!account,
    queryFn: async ({ signal }) => {
      const { rows, truncated } = await readPages(async (page) => {
        const body = await services.client.market.nfts<{ data?: { nft?: { contractAddress?: string; chainId?: number } }[]; total?: number }>({ owner: account!, ...page }, { signal });
        return { data: body?.data ?? [], total: body?.total ?? 0 };
      }, HELD_COLLECTIBLES_TO_SCAN, { signal, sleep: defaultSleep });
      return { collections: rows.map(({ nft }) => ({ contract: nft?.contractAddress, chainId: nft?.chainId })), cut: truncated };
    },
  });
  // A permission outlives the last item it let sell, so the collections the account sold from are read too.
  const sold = useQuery({
    queryKey: ["shop-sold-collections", account],
    enabled: !!account,
    queryFn: async ({ signal }) => {
      const read = (type: "order" | "bid") => fetchSellerSales({ seller: account!, type }, { cap: SALES_TO_SCAN, signal, sleep: defaultSleep }, services.client);
      // One after the other, for the server answers few sales reads at once.
      const orders = await read("order");
      const bids = await read("bid");
      const collections = [...orders.rows, ...bids.rows].map((row) => ({ contract: row.contractAddress, chainId: row.network === "ETHEREUM" ? eth : pol }));
      return { collections, cut: orders.truncated || bids.truncated };
    },
  });
  const sellable = useMemo(() => sellingGrants([...(held.data?.collections ?? []), ...(sold.data?.collections ?? [])]), [held.data, sold.data]);
  const sellingStatus = useQueries({
    queries: sellable.map((g) => ({
      queryKey: statusKey(g, account ?? ""),
      queryFn: ({ signal }) => oneCheck(() => getAuthorizationStatus(g, account!, undefined, services.reader), signal),
      staleTime: 30_000,
      enabled: !!account,
    })),
  });
  const selling = sellable.filter((_, i) => sellingStatus[i]?.data === true);
  const checking = held.isPending || sold.isPending || sellingStatus.some((q) => q.isPending);
  // A permission this page couldn't look for is said to be missing, never taken for one that isn't there.
  const partial = held.isError || sold.isError || !!held.data?.cut || !!sold.data?.cut || sellingStatus.some((q) => q.isError);

  if (!account) {
    return (
      <div className="shop-settings shop-settings--signed-out" data-testid="settings-signed-out">
        <MarketSignIn />
      </div>
    );
  }

  return (
    <main className="shop-settings" aria-labelledby="shop-settings-title">
      <h1 id="shop-settings-title" className={accessibility.visuallyHidden}>
        Settings
      </h1>
      <div className="shop-settings__row">
        <div className="shop-settings__label">Address</div>
        <div className="shop-settings__value shop-settings__address-row">
          <ProfilePic className="shop-settings__blockie" size={72} name={account} alt="" fallback="blockie" seed={account} ring={false} />
          <div className="shop-settings__address-container">
            <div className="shop-settings__address" title={account}>
              <span className="shop-settings__address-full">{account}</span>
              <span className="shop-settings__address-short">{shortAddress(account)}</span>
            </div>
            {/* keyed: a copy of the wallet shown before never reads as one of this wallet */}
            <CopyFeedback key={account} value={account} showTooltip={false} durationMs={1200} successAnnouncement="Address copied" errorAnnouncement="Couldn't copy the address">
              {(copy, state) => (
                <Button variant="secondary" size="sm" leadingIcon={state === "copied" ? <GeneralCheck size={16} /> : <GeneralCopy size={16} />} onClick={copy}>
                  {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy address"}
                </Button>
              )}
            </CopyFeedback>
          </div>
        </div>
      </div>
      <div className="shop-settings__row">
        <div className="shop-settings__label">Authorizations</div>
        <div className="shop-settings__value">
          {!selfCustody ? (
            <FlowBanner tone="info" title="Handled for you">
              Your account approves what each purchase needs as you buy{!checking && !partial && selling.length === 0 ? ", so there is nothing to set up here" : null}.
              {selling.some((grant) => controlOf(grant) === "revoke") ? " Selling lets the Marketplace transfer your items in a collection, and that stays on until you turn it off below." : null}
            </FlowBanner>
          ) : null}
          <Group label="For buying" grants={[...buying, ...grantedManagers]} account={account} controlOf={controlOf} />
          {bidding.length > 0 ? <Group label="For bidding" grants={bidding} account={account} controlOf={controlOf} /> : null}
          {renting.length > 0 ? <Group label="For renting" grants={renting} account={account} controlOf={controlOf} /> : null}
          {revocable.length > 0 || (!marketplace && selling.length > 0) ? (
            <Group label="Granted to the Marketplace" grants={marketplace ? revocable : [...revocable, ...selling]} account={account} controlOf={controlOf} />
          ) : null}
          {marketplace && selling.length > 0 ? <Group label="For selling" grants={selling} account={account} controlOf={controlOf} /> : null}
          {/* Always here, so a screen reader hears what it says as it changes. */}
          <p className="shop-settings__partial" role="status">
            {checking
              ? "Checking the collections you have items in or sold items from…"
              : partial
                ? "We couldn't check every collection you have items in or sold items from, so a permission to sell may be missing here."
                : null}
          </p>
        </div>
      </div>
    </main>
  );
}

export default function SettingsPage() {
  return (
    <EnsureQueryClient>
      <SettingsScreen />
    </EnsureQueryClient>
  );
}
