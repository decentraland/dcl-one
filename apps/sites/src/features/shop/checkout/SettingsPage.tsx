// from: marketplace@3bf3662f:webapp/src/components/SettingsPage/SettingsPage.tsx,
//       webapp/src/components/SignInPage (the signed-out redirect target, drawn by ../seller/pages/SellerSignIn);
//       shop@2d3bf62:app/src/App.tsx MarketplaceSettingsRedirect (/authorizations sends here).
//       Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd. /shop/authorizations aliases here.
// The permissions the account gave Decentraland's contracts that are on now, each with a button that turns it off. None is
// turned on here: each purchase, offer, sale or rental asks for the one it needs.
import { Alert, Button, CopyFeedback, GeneralCheck, GeneralCopy, ProfilePic, ShopContractLink } from "@dcl/one-ui";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import { ThirdwebError } from "@/data/lib/auth/thirdweb";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { WalletSignInEndedError } from "@/data/lib/auth/wallet";
import { ethereumChainId, settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { collectionNameQuery, itemPermissions, manaPermissions, permissionQuery, permissionSentQuery, type Permission } from "@/data/lib/shop/checkout/permissions";
import { keepSentPermission } from "@/data/lib/shop/checkout/permissionSends";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { isPendingTxError, isRevertedTxError, type TxPendingError } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { setAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { readPages } from "@shop/api/pages";
import { explorerAddressUrl, explorerTxUrl } from "@shop/checkout/chain/explorer";
import { provedNotSent } from "@shop/checkout/chain/metatx";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { friendlyError, isRejection, relayLimitText } from "@shop/checkout/lib/errors";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { fetchSellerSales } from "@shop/market/sales";
import { shortAddress } from "@shop/model/address";
import { chainLabel } from "@shop/model/chain";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import { walletRefused } from "../market/lib/tx";
import { MarketSignIn } from "../seller/pages/SellerSignIn";
import accessibility from "../ShopAccessibility.module.css";
import { holderName, limitText, permissionText, propertyName } from "./permissionText";
import { EnsureQueryClient, useShopServices } from "./services";
import styles from "./SettingsPage.module.css";

const HELD_COLLECTIBLES_TO_SCAN = 1000;
/** The account's own latest sales read for collections it no longer holds: listings that sold, and offers it accepted. */
const SALES_TO_SCAN = 1000;

/**
 * How an account turns a permission off: from its `wallet`, through the `relay` alone (an email account, on Polygon), or
 * not here.
 */
type Control = "wallet" | "relay" | "none";

const UNKNOWN = "We couldn't tell whether this was turned off. Wait a few minutes, then reload this page to check.";
const SIGN_IN_AGAIN = "Sign in again to turn this off. It's still on.";

/** Whether a revocation that failed with `e` may still land. A confirmation that ended is read right before the relay is asked: nothing was handed over. One the network rejected may still land: its nonce isn't spent, or another one ran at it. */
const mayHaveLanded = (e: unknown, signed: boolean) => signed && !provedNotSent(e) && !(e instanceof ReviewEndedError);

/** Why an email account's permission wasn't turned off. `sent`: this press, or one before it, may have reached the relay. */
function revokeFailure(e: unknown, sent: boolean, signedIn: boolean): string {
  if (sent) return UNKNOWN;
  if (!signedIn) return SIGN_IN_AGAIN;
  return `${relayLimitText(e) ?? "We couldn't turn this off right now. Try again later."} It's still on.`;
}

type RowProps = { permission: Permission; account: string; control: Control; onOff: (name: string) => void };

/** `twin`: another collection here has the same name, so its address tells them apart. */
function PermissionRow({ permission, account, control, onOff, title, twin = false }: RowProps & { title: string; twin?: boolean }) {
  const services = useShopServices();
  const wallet = useShopWallet();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; switchTo?: number } | null>(null);
  // Each press is the account's confirmation (`@shop/model/review`), ended when the page goes.
  const attempts = useReviewAttempts();
  /** A press whose outcome is unknown: it may still land, so no later failure says the permission is on. */
  const sent = useRef(false);
  const query = permissionQuery(permission, account, services.reader);
  const sentQuery = permissionSentQuery(permission, account, services.reader);
  /** On its way, whoever sent it: nothing else is sent for this permission until the chain says how it ended. */
  const { data: onItsWay = null } = useQuery(sentQuery);
  const network = chainLabel(permission.chainId);
  const holder = holderName(permission);
  const text = permissionText(permission);
  const named = `${twin ? `${title} (${shortAddress(permission.contractAddress)})` : title}, ${holder} on ${network}`;

  const settings = () => ({
    auth: permission,
    active: false,
    account,
    reader: services.reader,
    relayerUrl: services.relayerUrl,
    fetchImpl: services.fetchImpl,
  });

  function keep(hash: string) {
    keepSentPermission(account, permission.id, hash);
    qc.setQueryData(sentQuery.queryKey, hash);
  }

  /** What the chain says once it was turned off; a read that fails leaves that unknown. */
  async function readAgain() {
    await qc.invalidateQueries({ queryKey: query.queryKey });
    if (qc.getQueryState(query.queryKey)?.status === "error") setError({ text: UNKNOWN });
  }

  /** An email account's: only through the relay, and only under the sign-in that pressed it. */
  async function turnOffByRelay() {
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: revokeFailure(null, sent.current, false) });
    const signedIn = signedInAs(account);
    let signed = false;
    let ended = false;
    try {
      await setAuthorization({
        ...settings(),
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
        walletKind: "managed",
        relayOnly: true,
        review: liveWhile(attempts.begin(), signedIn),
      });
      return await readAgain();
    } catch (e) {
      sent.current ||= mayHaveLanded(e, signed);
      if (isPendingTxError(e)) return keep((e as TxPendingError).txHash);
      // Rejected by the network, the chain says whether it is still on now; unread, that is unknown as for any other.
      const now = isRevertedTxError(e) ? await qc.fetchQuery(query).then((s) => s.on, () => null) : null;
      // Off already, as when another one got there first: its row goes, with nothing to say.
      if (now !== false) setError({ text: revokeFailure(e, sent.current && now !== true, now === true || (signedIn() && !ended)) });
    }
    // Whatever the relay answered, the chain says whether it is still on: once it isn't, its row goes.
    if (signed) await qc.invalidateQueries({ queryKey: query.queryKey });
  }

  async function turnOffByWallet() {
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: sent.current ? UNKNOWN : "Connect your wallet again to turn this off. It's still on." });
    let signed = false;
    try {
      await setAuthorization({
        ...settings(),
        provider: {
          async request(asked) {
            const sends = asked.method === "eth_sendTransaction";
            const answer = await provider.request(asked).catch((e: unknown) => {
              sent.current ||= sends && !walletRefused(e);
              throw e;
            });
            signed ||= asked.method === "eth_signTypedData_v4";
            if (sends) keep(answer as string);
            return answer;
          },
        },
        walletKind: wallet.host?.walletKind ?? null,
        onRelayFailed: (e) => {
          sent.current ||= mayHaveLanded(e, signed);
          // What fails from here on is the wallet's own transaction, not what was signed for the relay.
          signed = false;
        },
        review: attempts.begin(),
      });
      await readAgain();
    } catch (e) {
      sent.current ||= mayHaveLanded(e, signed);
      if (isPendingTxError(e)) return keep((e as TxPendingError).txHash);
      if (isWrongNetworkError(e) && !sent.current) return setError({ text: `Switch your wallet to ${chainLabel(e.required)} to turn this off.`, switchTo: e.required });
      const now = await qc.fetchQuery(query).then((s) => s.on, () => null);
      // Off already: its row goes, with nothing to say.
      if (now === false) return;
      const declined = isRejection(e);
      setError({ text: sent.current || (declined && now === null) ? UNKNOWN : declined ? "You declined it in your wallet. It's still on." : friendlyError(e, "That didn't go through. Try again.") });
    }
  }

  async function turnOff() {
    setBusy(true);
    setError(null);
    // Another tab may have sent it since this one looked.
    if (!(await qc.fetchQuery(sentQuery)) && qc.getQueryData(query.queryKey)?.on !== false) {
      await (control === "relay" ? turnOffByRelay() : turnOffByWallet());
      // One that ended is let go, once the permission was read after it.
      await qc.invalidateQueries({ queryKey: sentQuery.queryKey });
    }
    setBusy(false);
    if (qc.getQueryData(query.queryKey)?.on === false) onOff(named);
  }

  const txUrl = onItsWay ? explorerTxUrl(permission.chainId, onItsWay) : null;
  return (
    <li className={styles.permission} data-testid="authorization">
      <div className={styles.about}>
        <h3 className={styles.name}>{title}</h3>
        {twin ? (
          <p className={styles.text}>
            Collection <ShopContractLink name={shortAddress(permission.contractAddress)} href={explorerAddressUrl(permission.chainId, permission.contractAddress)} />
          </p>
        ) : null}
        <p className={styles.text}>
          <ShopContractLink name={holder} href={explorerAddressUrl(permission.chainId, permission.spenderAddress)} /> on {network}
        </p>
        <p className={styles.text}>{text.what}</p>
        {control === "none" ? null : <p className={styles.text}>If you turn it off, {text.off}</p>}
        {control === "wallet" && permission.chainId !== settlementChainId() ? <p className={styles.text}>Turning it off has an Ethereum network fee, paid in ETH.</p> : null}
        {onItsWay && !busy ? (
          <Alert className={styles.failed} tone="error" action={txUrl ? <ShopContractLink name="View transaction" href={txUrl} /> : undefined}>
            {UNKNOWN}
          </Alert>
        ) : error ? (
          <Alert
            className={styles.failed}
            tone="error"
            action={
              error.switchTo ? (
                <Button variant="secondary" size="sm" onClick={() => void wallet.switchTo(error.switchTo!)} disabled={wallet.pendingChainId != null}>
                  Switch to {chainLabel(error.switchTo)}
                </Button>
              ) : undefined
            }
          >
            {error.text}
          </Alert>
        ) : null}
      </div>
      <div className={styles.action}>
        {control === "none" ? (
          <p className={styles.status}>An email account can&apos;t turn this off here.</p>
        ) : (
          <Button variant="secondary" size="sm" loading={busy} disabled={busy || onItsWay !== null} aria-label={`Turn off ${named}`} onClick={() => void turnOff()}>
            Turn off
          </Button>
        )}
        <p className={styles.progress} role="status">
          {busy ? (control === "relay" || onItsWay ? "Turning it off…" : "Confirm it in your wallet") : null}
        </p>
      </div>
    </li>
  );
}

/** The permissions of `account` that are on, and how far the page got looking for them. */
function usePermissions(account: string | null) {
  const services = useShopServices();
  const eth = ethereumChainId();
  const pol = settlementChainId();
  const held = useQuery({
    queryKey: ["shop-held-collections", account],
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
  const mana = useMemo(() => manaPermissions(eth, pol), [eth, pol]);
  const items = useMemo(() => itemPermissions(eth, [...(held.data?.collections ?? []), ...(sold.data?.collections ?? [])]), [eth, held.data, sold.data]);
  const all = useMemo(() => [...mana, ...items], [mana, items]);
  const states = useQueries({ queries: all.map((p) => ({ ...permissionQuery(p, account ?? "", services.reader), enabled: !!account })) });
  const on = all.flatMap((permission, i) => {
    const state = states[i]?.data;
    return state?.on ? [{ permission, state }] : [];
  });
  // The names of the collections with a permission on: two can share one.
  const collections = [...new Set(on.filter(({ permission, state }) => state.amount === null && !propertyName(permission)).map(({ permission }) => permission.contractAddress))];
  const read = useQueries({ queries: collections.map(collectionNameQuery) });
  const names = new Map(collections.map((contract, i) => [contract, read[i]?.data || shortAddress(contract)]));
  const failed = [held, sold, ...states].filter((q) => q.isError && q.data === undefined);
  return {
    mana: on.filter(({ state }) => state.amount !== null),
    items: on.filter(({ state }) => state.amount === null),
    names,
    checking: held.isLoading || sold.isLoading || states.some((q) => q.isLoading),
    failed: failed.length > 0,
    /** The account has more items or sales than the page reads. */
    cut: !!held.data?.cut || !!sold.data?.cut,
    retry: () => void Promise.all(failed.map((q) => q.refetch())),
  };
}

function SettingsScreen() {
  const wallet = useShopWallet();
  const account = wallet.account;
  const kind = wallet.host?.walletKind ?? null;
  const pol = settlementChainId();
  const controlOf = ({ chainId }: Permission): Control => (showsWalletConfirmations(kind) ? "wallet" : kind === "managed" && chainId === pol ? "relay" : "none");
  const { mana, items, names, checking, failed, cut, retry } = usePermissions(account);
  const intro = useRef<HTMLParagraphElement>(null);
  const [turnedOff, setTurnedOff] = useState("");

  if (!account) {
    return (
      <div data-testid="settings-signed-out">
        <MarketSignIn />
      </div>
    );
  }

  // The button that had the focus goes with its row.
  const onOff = (name: string) => {
    setTurnedOff(`Turned off: ${name}.`);
    intro.current?.focus();
  };
  const none = mana.length === 0 && items.length === 0;

  return (
    <main className={styles.page} aria-labelledby="shop-settings-title">
      <h1 id="shop-settings-title" className={accessibility.visuallyHidden}>
        Settings
      </h1>
      <div className={styles.row}>
        <div className={styles.label}>Address</div>
        <div className={`${styles.value} ${styles.address}`}>
          <ProfilePic size={72} name={account} alt="" fallback="blockie" seed={account} ring={false} />
          <div>
            <div className={styles.addressText} title={account}>
              <span className={styles.full}>{account}</span>
              <span className={styles.short}>{shortAddress(account)}</span>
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
      <div className={styles.row}>
        <div className={styles.label}>Authorizations</div>
        <div className={styles.value}>
          <p ref={intro} tabIndex={-1} className={styles.intro}>
            These are the permissions you gave Decentraland&apos;s contracts when you bought, sold, rented or made an offer. If you turn one off and need it again, the Shop asks for it then.{" "}
            {/* A wallet's goes through the relay, or from the wallet itself when that is down. */}
            {showsWalletConfirmations(kind) ? "Turning one off on Polygon is usually free. If it isn't, your wallet shows the fee first." : "Turning one off on Polygon is free."}
          </p>
          {failed ? (
            <div className={styles.unread}>
              <Alert tone="warning" action={<Button variant="secondary" size="sm" onClick={retry}>Try again</Button>}>
                We couldn&apos;t check all your permissions, so one may be missing here.
              </Alert>
            </div>
          ) : null}
          {mana.length > 0 ? (
            <section className={styles.group} aria-labelledby="shop-settings-mana">
              <h2 id="shop-settings-mana" className={styles.groupTitle}>
                Your MANA
              </h2>
              <ul className={styles.list}>
                {mana.map(({ permission, state }) => (
                  <PermissionRow key={`${account}:${permission.id}`} permission={permission} account={account} control={controlOf(permission)} onOff={onOff} title={limitText(state.amount ?? 0n)} />
                ))}
              </ul>
            </section>
          ) : null}
          {items.length > 0 ? (
            <section className={styles.group} aria-labelledby="shop-settings-items">
              <h2 id="shop-settings-items" className={styles.groupTitle}>
                Your items
              </h2>
              <ul className={styles.list}>
                {items.map(({ permission }) => {
                  const row = { permission, account, control: controlOf(permission), onOff };
                  const property = propertyName(permission);
                  const key = `${account}:${permission.id}`;
                  if (property) return <PermissionRow key={key} {...row} title={`All your ${property}`} />;
                  const name = names.get(permission.contractAddress) ?? shortAddress(permission.contractAddress);
                  const twin = [...names.values()].filter((other) => other.trim().toLowerCase() === name.trim().toLowerCase()).length > 1;
                  return <PermissionRow key={key} {...row} title={`All your items in ${name}`} twin={twin} />;
                })}
              </ul>
            </section>
          ) : null}
          {/* Always here, so a screen reader hears what it says as it changes. */}
          <p className={styles.status} role="status">
            {checking
              ? "Checking your permissions…"
              : cut
                ? "You have more items or sales than this page checks, so a permission may be missing here."
                : none && !failed
                  ? "Nothing is on for your MANA or the items you have."
                  : null}
          </p>
          <p className={accessibility.visuallyHidden} role="status">
            {turnedOff}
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
