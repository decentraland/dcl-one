// from: marketplace@3bf3662f:webapp/src/components/SettingsPage/SettingsPage.tsx,
//       webapp/src/components/SignInPage (the signed-out redirect target, drawn by ../seller/pages/SellerSignIn);
//       shop@2d3bf62:app/src/App.tsx MarketplaceSettingsRedirect (/authorizations sends here).
//       Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd. /shop/authorizations aliases here.
// The permissions the account gave Decentraland's contracts that are on now, each with a button that turns it off. None is
// turned on here: each purchase, offer, sale or rental asks for the one it needs.
import { Alert, Button, cardRarity, CopyFeedback, GeneralCheck, GeneralCopy, ProfilePic, ShopCategoryLandsIcon, ShopCategoryNamesIcon, ShopCollectionBadge, ShopContractLink, ShopManaMark, useShopQuery } from "@dcl/one-ui";
import { onlineManager, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState, type ReactNode } from "react";

import { ThirdwebError } from "@/data/lib/auth/thirdweb";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { WalletSignInEndedError } from "@/data/lib/auth/wallet";
import { ethereumChainId, settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { collectionNameQuery, itemPermissions, manaPermissions, permissionQuery, permissionSentQuery, readPermissionNow, type Permission } from "@/data/lib/shop/checkout/permissions";
import { keepSentPermission, sentPermission } from "@/data/lib/shop/checkout/permissionSends";
import { shopReads } from "@/data/lib/shop/reads";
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
import { collectionPreviewQuery } from "@shop/discovery/lib/collectionPreview";
import { fetchSellerSales } from "@shop/market/sales";
import { shortAddress } from "@shop/model/address";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { assertReviewLive, liveWhile, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { SHOP_BASE } from "@shop/route-aliases";
import { CardLink } from "../discovery/components/CardLink";
import { walletRefused } from "../market/lib/tx";
import { MarketSignIn } from "../seller/pages/SellerSignIn";
import accessibility from "../ShopAccessibility.module.css";
import { actionOf, ACTIONS, alsoFor, holderName, limitText, permissionText, propertyName } from "./permissionText";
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
const NOT_SENT = "That didn't go through. Try again.";
const SIGN_IN_AGAIN = "Sign in again to turn this off. It's still on.";

/** Whether a revocation that failed with `e` may still land. A confirmation that ended is read right before the relay is asked: nothing was handed over. One the network rejected may still land: its nonce isn't spent, or another one ran at it. */
const mayHaveLanded = (e: unknown, signed: boolean) => signed && !provedNotSent(e) && !(e instanceof ReviewEndedError);

/** Why an email account's permission wasn't turned off. `sent`: this press, or one before it, may have reached the relay. */
function revokeFailure(e: unknown, sent: boolean, signedIn: boolean): string {
  if (sent) return UNKNOWN;
  if (!signedIn) return SIGN_IN_AGAIN;
  return `${relayLimitText(e) ?? "We couldn't turn this off right now. Try again later."} It's still on.`;
}

/** `text`, which names MANA or an amount of it, after the mark of the MANA of `chainId` and never on two lines. */
function Mana({ chainId, text }: { chainId: number; text: string }) {
  return (
    <span className={styles.mana}>
      <ShopManaMark network={isPolygon(chainId) ? "polygon" : "ethereum"} chainId={chainId} size={14} />
      {text}
    </span>
  );
}

/** `text` with MANA's mark where it first names it, before its amount when it says one. */
function WithMana({ text, chainId }: { text: string; chainId: number }) {
  const named = /(\d\S* )?\bMANA\b/.exec(text);
  if (!named) return text;
  return (
    <>
      {text.slice(0, named.index)}
      <Mana chainId={chainId} text={named[0]} />
      {text.slice(named.index + named[0].length)}
    </>
  );
}

/** A collection, with the picture of its first item: its address stands for a name that isn't known. */
function CollectionTitle({ contract, name }: { contract: string; name: string }) {
  const { key, read, staleMs } = collectionPreviewQuery(contract, shopReads);
  const first = useShopQuery(key, read, { staleMs }).data?.items[0];
  return <ShopCollectionBadge wrap linkComponent={CardLink} href={`${SHOP_BASE}/collection/${contract}`} name={name} image={first?.thumbnail} rarity={cardRarity(first?.rarity)} label={(shown) => <>All your items in {shown}</>} />;
}

function PropertyTitle({ name }: { name: string }) {
  return (
    <span className={styles.property}>
      <span className={styles.propertyIcon}>{name === "NAMEs" ? <ShopCategoryNamesIcon /> : <ShopCategoryLandsIcon />}</span>
      All your {name}
    </span>
  );
}

type RowProps = { permission: Permission; account: string; control: Control; onOff: (name: string) => void };

/** `title` names it in words and `heading` draws it. `twin`: another collection here has the same name, so its address tells them apart. */
function PermissionRow({ permission, account, control, onOff, title, heading, twin = false }: RowProps & { title: string; heading: ReactNode; twin?: boolean }) {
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
  const also = alsoFor(permission);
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

  /** One whose receipt never came. The wallet's was kept as it was sent, and another tab may have sent a later one since: that one stays. */
  function keepPending({ txHash }: TxPendingError) {
    if (!sentPermission(account, permission.id)) keep(txHash);
  }

  const readNow = async () => (await readPermissionNow(qc, permission, account, services.reader))?.on ?? null;

  /** What the chain says once it was turned off; a read that fails leaves that unknown. */
  async function readAgain() {
    if ((await readNow()) === null) setError({ text: UNKNOWN });
  }

  /**
   * `pressed`, while the connection is up and nothing sent for this permission is on its way. Whoever asks the wallet reads
   * it last: the site's reads the account and the network first, and another tab may send its own meanwhile.
   */
  const whileUnsent = (pressed: ReviewToken) => liveWhile(pressed, () => onlineManager.isOnline() && !sentPermission(account, permission.id));

  /** Right before the wallet is asked for a transaction it pays for: since the press, another tab or the relay may have turned it off. */
  async function assertStillOn(review: ReviewToken) {
    if (!(await readNow())) throw new ReviewEndedError();
    assertReviewLive(review);
  }

  /** An email account's: only through the relay, and only under the sign-in that pressed it. */
  async function turnOffByRelay(review: ReviewToken) {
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
        review: liveWhile(review, signedIn),
      });
      return await readAgain();
    } catch (e) {
      sent.current ||= mayHaveLanded(e, signed);
      if (isPendingTxError(e)) return keepPending(e as TxPendingError);
      // Rejected by the network, the chain says whether it is still on now; unread, that is unknown as for any other.
      const now = isRevertedTxError(e) ? await readNow() : null;
      // Off already, as when another one got there first: its row goes, with nothing to say.
      if (now !== false) setError({ text: revokeFailure(e, sent.current && now !== true, now === true || (signedIn() && !ended)) });
    }
    // Whatever the relay answered, the chain says whether it is still on: once it isn't, its row goes.
    if (signed) await readNow();
  }

  async function turnOffByWallet(pressed: ReviewToken) {
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: sent.current ? UNKNOWN : "Connect your wallet again to turn this off. It's still on." });
    const review = whileUnsent(pressed);
    let signed = false;
    try {
      await setAuthorization({
        ...settings(),
        provider: {
          async request(asked) {
            const sends = asked.method === "eth_sendTransaction";
            if (sends) await assertStillOn(review);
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
        review,
      });
      await readAgain();
    } catch (e) {
      if (e instanceof ReviewEndedError) {
        // Off or on its way already: its row goes, or links the one on its way.
        const needless = qc.getQueryData(query.queryKey)?.on === false || sentPermission(account, permission.id);
        return needless ? undefined : setError({ text: sent.current ? UNKNOWN : NOT_SENT });
      }
      sent.current ||= mayHaveLanded(e, signed);
      if (isPendingTxError(e)) return keepPending(e as TxPendingError);
      if (isWrongNetworkError(e) && !sent.current) return setError({ text: `Switch your wallet to ${chainLabel(e.required)} to turn this off.`, switchTo: e.required });
      const now = await readNow();
      // Off already: its row goes, with nothing to say.
      if (now === false) return;
      const declined = isRejection(e);
      setError({ text: sent.current || (declined && now === null) ? UNKNOWN : declined ? "You declined it in your wallet. It's still on." : friendlyError(e, NOT_SENT) });
    }
  }

  async function turnOff() {
    const offline = () => setError({ text: sent.current ? UNKNOWN : NOT_SENT });
    // The check below would wait for the connection, and the wallet open by itself when it is back.
    if (!onlineManager.isOnline()) return offline();
    // Begun with the press, so a page that goes while it looks sends nothing.
    const review = attempts.begin();
    setBusy(true);
    setError(null);
    // Another tab may have sent it since this one looked.
    if (!(await qc.fetchQuery(sentQuery)) && qc.getQueryData(query.queryKey)?.on !== false) {
      if (!onlineManager.isOnline()) offline();
      else await (control === "relay" ? turnOffByRelay(review) : turnOffByWallet(review));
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
        <h3 className={styles.name}>{heading}</h3>
        {also ? <p className={styles.also}>{also}</p> : null}
        {twin ? (
          <p className={styles.text}>
            Collection <ShopContractLink name={shortAddress(permission.contractAddress)} href={explorerAddressUrl(permission.chainId, permission.contractAddress)} />
          </p>
        ) : null}
        <p className={styles.text}>
          <ShopContractLink name={holder} href={explorerAddressUrl(permission.chainId, permission.spenderAddress)} /> on {network}
        </p>
        <p className={styles.text}>
          <WithMana text={text.what} chainId={permission.chainId} />
        </p>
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
    // A wallet's window that closes doesn't read them all again.
    refetchOnWindowFocus: false,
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
    // A wallet's window that closes doesn't read them all again.
    refetchOnWindowFocus: false,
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
  // What an earlier read said may have changed since. A permission it read as on is listed, so none is missing for it.
  const unsure = [held, sold, ...states.filter((q) => !q.data?.on)];
  /** Offline, a read waits for the connection, and goes on by itself when it is back. */
  const offline = unsure.some((q) => q.isPaused);
  const failed = unsure.filter((q) => q.isError && !q.isPaused);
  return {
    on,
    names,
    offline,
    checking: unsure.some((q) => q.isPending || q.isFetching),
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
  const { on, names, offline, checking, failed, cut, retry } = usePermissions(account);
  const intro = useRef<HTMLDivElement>(null);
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
  const row = ({ permission, state }: (typeof on)[number]) => {
    const shared = { permission, account, control: controlOf(permission), onOff };
    const key = `${account}:${permission.id}`;
    if (state.amount !== null) return <PermissionRow key={key} {...shared} title={limitText(state.amount)} heading={<WithMana text={limitText(state.amount)} chainId={permission.chainId} />} />;
    const property = propertyName(permission);
    if (property) return <PermissionRow key={key} {...shared} title={`All your ${property}`} heading={<PropertyTitle name={property} />} />;
    const contract = permission.contractAddress;
    const name = names.get(contract) ?? shortAddress(contract);
    const twin = [...names.values()].filter((other) => other.trim().toLowerCase() === name.trim().toLowerCase()).length > 1;
    return <PermissionRow key={key} {...shared} title={`All your items in ${name}`} heading={<CollectionTitle contract={contract} name={name} />} twin={twin} />;
  };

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
          <div ref={intro} tabIndex={-1} className={styles.intro}>
            <Alert tone="info" role="note">
              You gave these permissions when you bought, sold, rented or made an offer. If you turn one off, the Shop asks you again the next time it needs it.{" "}
              {/* A wallet's goes through the relay, or from the wallet itself when that is down. */}
              {showsWalletConfirmations(kind) ? "Turning one off on Polygon is usually free; if it isn't, your wallet shows the fee first." : "Turning one off on Polygon is free."}
            </Alert>
          </div>
          {failed ? (
            <div className={styles.unread}>
              <Alert tone="warning" action={<Button variant="secondary" size="sm" onClick={retry}>Try again</Button>}>
                We couldn&apos;t check all your permissions, so one may be missing here.
              </Alert>
            </div>
          ) : null}
          {(Object.keys(ACTIONS) as (keyof typeof ACTIONS)[]).map((action) => {
            const rows = on.filter(({ permission }) => actionOf(permission) === action);
            return rows.length === 0 ? null : (
              <section key={action} className={styles.group} aria-labelledby={`shop-settings-${action}`}>
                <h2 id={`shop-settings-${action}`} className={styles.groupTitle}>
                  {ACTIONS[action]}
                </h2>
                <ul className={styles.list}>{rows.map(row)}</ul>
              </section>
            );
          })}
          {/* Always here, so a screen reader hears what it says as it changes. */}
          <p className={styles.status} role="status">
            {offline
              ? "You're offline. We'll check your permissions when you're back online."
              : checking
                ? "Checking your permissions…"
                : cut
                  ? "You have more items or sales than this page checks, so a permission may be missing here."
                  : on.length === 0 && !failed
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
