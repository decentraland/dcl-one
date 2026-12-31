// from: marketplace@3bf3662f:webapp/src/components/SettingsPage/SettingsPage.tsx,
//       webapp/src/components/SignInPage (the signed-out redirect target, drawn by ../seller/pages/SellerSignIn);
//       shop@2d3bf62:app/src/App.tsx MarketplaceSettingsRedirect (/authorizations sends here).
//       Marketplace UI: Apache-2.0, Copyright 2020 Metaverse Holdings Ltd. /shop/authorizations aliases here.
// The permissions the account gave Decentraland's contracts that are on now, each with a button that turns it off. None is
// turned on here: each purchase, offer, sale or rental asks for the one it needs.
import { Alert, Button, cardRarity, CopyFeedback, GeneralCheck, GeneralCopy, ProfilePic, ShopCategoryLandsIcon, ShopCategoryNamesIcon, ShopCollectionBadge, ShopContractLink, ShopManaMark, useShopQuery } from "@dcl/one-ui";
import { onlineManager, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { ThirdwebError } from "@/data/lib/auth/thirdweb";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { WalletSignInEndedError } from "@/data/lib/auth/wallet";
import { ethereumChainId, settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { collectionNameQuery, itemPermissions, manaPermissions, openGrantsQuery, permissionKeys, permissionQuery, permissionSentQuery, readPermissionNow, type Permission, type PermissionState } from "@/data/lib/shop/checkout/permissions";
import { inTurn, keepSentPermission, noteUnknownSend, raisePermissionBlock, sentPermission, unknownSendSince } from "@/data/lib/shop/checkout/permissionSends";
import { shopReads } from "@/data/lib/shop/reads";
import { defaultSleep } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { isPendingTxError, isRevertedTxError, type TxRevertedError } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { AuthorizationKind, GrantReviewError, setAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { reportUnauthorized } from "../market/lib/funnelEvents";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { AttemptGrantOpenError, AttemptOpenError } from "@shop/checkout/chain/attempts";
import { readPages } from "@shop/api/pages";
import { explorerAddressUrl, explorerTxUrl } from "@shop/checkout/chain/explorer";
import { isGaslessUnavailable, provedNotSent } from "@shop/checkout/chain/metatx";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { friendlyError, isRejection, relayLimitText } from "@shop/checkout/lib/errors";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { collectionPreviewQuery } from "@shop/discovery/lib/collectionPreview";
import { fetchSellerSales } from "@shop/market/sales";
import { shortAddress } from "@shop/model/address";
import { chainLabel, gasTokenSymbol, isPolygon } from "@shop/model/chain";
import { assertReviewLive, liveWhile, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import { SHOP_BASE } from "@shop/route-aliases";
import { CardLink } from "../discovery/components/CardLink";
import { useRelaysOnly } from "../market/components/kit";
import { PayFeeAlert, type PayOffer, payOffer } from "../market/components/payFee";
import { CANT_COMPLETE } from "../market/lib/metaTx";
import { noFundsForFee, walletRefused } from "../market/lib/tx";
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
/** Nothing was sent for this one: it can be, once the other ends. */
const ANOTHER_ON_ITS_WAY = "Another permission is still being turned off. Wait a few minutes, then try again.";
/** While an earlier request to turn it on may still land. */
const MAY_COME_BACK = "An earlier request to turn this on may still go through. If you turn it off now, it could come back on, so check here again later.";
const OFF_FOR_NOW = "It's off now, but an earlier request to turn it on may still go through. If it does, you'll see it here and can turn it off again.";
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

/**
 * The wallet is asked for a permission in one tab at a time. The relay runs an account's signatures for a token in order, so
 * on its network all of a token's permissions take turns.
 */
const turnOf = (account: string, { chainId, contractAddress, id }: Permission) =>
  `dcl:shop:permission-off:${account.toLowerCase()}:${chainId === settlementChainId() ? contractAddress.toLowerCase() : id}`;

/**
 * `heading` draws it and `named` says it in words. `twin`: another collection here has the same name, so its address tells
 * them apart. `sameHolder`: another row reads the same, so the address of who holds it does.
 */
type Row = { permission: Permission; named: string; heading: ReactNode; twin: boolean; sameHolder: boolean; /** Off by now, and listed for `grants` alone. */ off: boolean; /** The requests to turn it on that may still land. */ grants: readonly string[] };

/**
 * `hadFocus` is set when the row goes with the focus, or with the press that turned it off when nothing has it by then.
 * `all`: every permission the page looked for, on or not.
 */
function PermissionRow({ permission, account, control, named, heading, twin, sameHolder, off, grants, hadFocus, all }: Row & { account: string; control: Control; hadFocus: RefObject<boolean>; all: Permission[] }) {
  const services = useShopServices();
  const wallet = useShopWallet();
  const relaysOnly = useRelaysOnly();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  /** Its wallet is open, asking for this. */
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<{ text: string; switchTo?: number; /** Another sign-in is what it takes. */ signIn?: boolean; /** The relay sent nothing, and the wallet can. */ pays?: PayOffer; tone?: "warning" } | null>(null);
  // Each press is the account's confirmation (`@shop/model/review`), ended when the page goes.
  const attempts = useReviewAttempts();
  /** A press whose outcome is unknown: it may still land, so no later failure says the permission is on. */
  const sent = useRef(false);
  /** Being turned off from here, or just turned off. */
  const pressed = useRef(false);
  const query = permissionQuery(permission, account, services.reader);
  const sentQuery = permissionSentQuery(permission, account, services.reader);
  /** On its way, whoever sent it: nothing else is sent for this permission until the chain says how it ended. */
  const { data: onItsWay = null } = useQuery(sentQuery);
  const network = chainLabel(permission.chainId);
  const turn = turnOf(account, permission);
  const text = permissionText(permission);
  const also = alsoFor(permission);
  const li = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const row = li.current;
    return () => {
      hadFocus.current ||= !!row?.contains(document.activeElement) || (pressed.current && document.activeElement === document.body);
    };
  }, [hadFocus]);

  /** Its owner is asked whether to pay for it: that choice takes the button's place. */
  const choosing = !!error?.pays && !onItsWay && !busy;
  /** It has no button to turn it off: its owner is choosing, or it is off. */
  const noButton = choosing || off;
  const chose = useRef(noButton);
  const turnOffButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (chose.current === noButton) return;
    chose.current = noButton;
    // The focus went with the button it was on: it stays in the row, never on a button that wasn't chosen.
    const at = document.activeElement;
    if (at === document.body || at === li.current) (noButton ? li.current : turnOffButton.current)?.focus({ preventScroll: true });
  }, [noButton]);

  const settings = () => ({
    auth: permission,
    active: false,
    // Its row says so by the button.
    told: grants,
    account,
    reader: services.reader,
    relayerUrl: services.relayerUrl,
    fetchImpl: services.fetchImpl,
  });

  /** As soon as it is sent, so a reload or another tab finds it. `sentQuery` lets it go once the chain says how it ended. */
  function keep(hash: string, fromWallet = false) {
    keepSentPermission(account, permission.id, hash, fromWallet);
    qc.setQueryData(sentQuery.queryKey, hash);
  }

  const readNow = async () => (await readPermissionNow(qc, permission, account, services.reader))?.on ?? null;

  /** What is on its way for `one`, asked again. A row that goes cancels the check it began, which this one may have joined. */
  const checkSent = (one: Permission) => qc.fetchQuery(permissionSentQuery(one, account, services.reader)).catch(() => sentPermission(account, one.id)?.hash ?? null);

  /**
   * Whether another permission that shares its turn has one on its way: a page that was reloaded lost the turn it held. One
   * the wallet sent itself takes no place in the relay's order. It looks no further once `connected` ends.
   */
  async function anotherOnItsWay(connected: () => boolean): Promise<boolean> {
    for (const other of all) {
      if (other.id === permission.id || turnOf(account, other) !== turn) continue;
      const sent = sentPermission(account, other.id);
      if (sent && !sent.fromWallet && connected() && (await checkSent(other))) return true;
    }
    return false;
  }

  /** What was handed over may still land, if `may`. The other tabs are told too: a press that waits there doesn't go on by itself. */
  function noteSent(may: boolean) {
    if (!may) return;
    sent.current = true;
    noteUnknownSend(account, permission.id);
  }

  /** Where the network rejected it, if that is what `e` says: no later read tells what was true before, as another one may have run. */
  function noteRejected(e: unknown) {
    if (isRevertedTxError(e)) raisePermissionBlock(account, permission.id, (e as TxRevertedError).receipt.blockNumber);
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

  /** The requests to turn it on, looked for again: its row says the ones it finds, and waits for another press. */
  const lookForGrants = () => qc.invalidateQueries({ queryKey: openGrantsQuery(all, account, services.reader).queryKey });

  /** An email account's: only through the relay, and only under the sign-in that pressed it. */
  /** The old Marketplace's event for a permission turned off; one over minting has none. */
  const toldOff = () => {
    if (permission.kind !== AuthorizationKind.Minter) void reportUnauthorized({ type: permission.kind === AuthorizationKind.Allowance ? "allowance" : "approval", contractAddress: permission.contractAddress, authorizedAddress: permission.spenderAddress, chainId: permission.chainId });
  };

  async function turnOffByRelay(review: ReviewToken) {
    const provider = wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: revokeFailure(null, sent.current, false), signIn: !sent.current });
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
        onRelayed: keep,
      });
      toldOff();
      return;
    } catch (e) {
      if (e instanceof AttemptGrantOpenError) return lookForGrants();
      // Another request for it since its row was read, which may be one to turn it on.
      if (e instanceof GrantReviewError) await lookForGrants();
      noteSent(mayHaveLanded(e, signed));
      noteRejected(e);
      if (isPendingTxError(e)) return;
      // Rejected by the network, the chain says whether it is still on now; unread, that is unknown as for any other.
      const now = isRevertedTxError(e) ? await readNow() : null;
      // Off already, as when another one got there first: its row goes, with nothing to say.
      const maySent = sent.current && now !== true;
      const stillIn = now === true || (signedIn() && !ended);
      if (now !== false) setError({ text: revokeFailure(e, maySent, stillIn), signIn: !maySent && !stillIn });
      // Whatever the relay answered, the chain says whether it is still on: once it isn't, its row goes. One the network
      // rejected was read above, as of its block, which a second read could be behind.
      if (signed && !isRevertedTxError(e)) await readNow();
    }
  }

  /** On Polygon through the relay, and from the wallet only once its owner chose to pay the fee (`paying`). */
  async function turnOffByWallet(pressed: ReviewToken, paying?: Eip1193Provider) {
    const provider = paying ?? wallet.host?.provider?.() ?? null;
    if (!provider) return setError({ text: sent.current ? UNKNOWN : "Connect your wallet again to turn this off. It's still on." });
    const review = whileUnsent(pressed);
    let signed = false;
    try {
      await setAuthorization({
        ...settings(),
        provider: {
          async request(asked) {
            const sends = asked.method === "eth_sendTransaction";
            const signs = asked.method === "eth_signTypedData_v4";
            if (sends) {
              await assertStillOn(review);
            }
            if (sends || signs) setAsking(true);
            const answer = await provider
              .request(asked)
              .catch((e: unknown) => {
                noteSent(sends && !walletRefused(e));
                throw e;
              })
              .finally(() => setAsking(false));
            signed ||= signs;
            // Not its own while something signed for the relay may still land: that one does take a place in the relay's order.
            if (sends) keep(answer as string, !sent.current);
            return answer;
          },
        },
        walletKind: wallet.host?.walletKind ?? null,
        ...(paying ? { gasless: false } : { relayOnly: permission.chainId === settlementChainId() }),
        onRelayed: keep,
        review,
      });
      toldOff();
    } catch (e) {
      if (e instanceof AttemptGrantOpenError) return lookForGrants();
      // Another request for it since its row was read, which may be one to turn it on.
      if (e instanceof GrantReviewError) await lookForGrants();
      if (e instanceof AttemptOpenError) {
        sent.current = true;
        return setError({ text: UNKNOWN });
      }
      if (e instanceof ReviewEndedError) {
        // Off or on its way already: its row goes, or links the one on its way.
        const needless = qc.getQueryData(query.queryKey)?.on === false || sentPermission(account, permission.id);
        return needless ? undefined : setError({ text: sent.current ? UNKNOWN : NOT_SENT });
      }
      noteSent(mayHaveLanded(e, signed));
      noteRejected(e);
      if (isPendingTxError(e)) return;
      const limited = relayLimitText(e);
      if (isWrongNetworkError(e) && !sent.current) return setError({ text: `Switch your wallet to ${network} to turn this off.`, switchTo: permission.chainId });
      const now = await readNow();
      // Off already: its row goes, with nothing to say.
      if (now === false) return;
      // A relay's refusal carries the relay's words, which can sound like the wallet's.
      const relays = isGaslessUnavailable(e);
      const declined = !relays && isRejection(e);
      if (sent.current || (declined && now === null)) return setError({ text: UNKNOWN });
      if (declined) return setError({ text: "You declined it in your wallet. It's still on." });
      // Never once a press before may have sent it, or something else on the same permission: paying for it could be for nothing.
      if (relays) {
        if (e.earlierOpen) return setError({ text: UNKNOWN });
        const pays = (!relaysOnly && payOffer(e)) || undefined;
        return setError({ text: limited ?? NOT_SENT, pays });
      }
      setError({ text: noFundsForFee(e) ? `You don't have enough ${gasTokenSymbol(permission.chainId)} for the network fee.` : friendlyError(e, NOT_SENT) });
    }
  }

  async function turnOff(paying?: Eip1193Provider) {
    const stop = () => setError({ text: sent.current ? UNKNOWN : NOT_SENT });
    if (!onlineManager.isOnline()) return stop();
    // Whether it stayed up since the press. A check that waits for it goes on when it is back, and the wallet would open by itself.
    let connected = true;
    const unsubscribe = onlineManager.subscribe((online) => {
      connected &&= online;
    });
    // Begun with the press, so a page that goes while it looks sends nothing. It ends with the connection too: it is read
    // right before each request, after what is read to sign.
    const review = liveWhile(attempts.begin(), () => connected);
    const pressedAt = Date.now();
    pressed.current = true;
    setBusy(true);
    setError(null);
    try {
      await inTurn(services.locks, turn, async (waited) => {
        if (!connected) return stop();
        // Another tab may have sent it since this one looked.
        if (!review.live() || (await checkSent(permission))) return;
        // Its signature would take the same place in the relay's order, where only one of the two can run.
        if ((await anotherOnItsWay(() => connected)) && connected) return sent.current ? stop() : setError({ text: ANOTHER_ON_ITS_WAY, tone: "warning" });
        // Another tab may have turned it off too, and be done by now: nothing is signed on what the page read before the press.
        const on = await readNow();
        if (on === false) return;
        // Or handed it to its wallet during the wait, which didn't say whether it was sent.
        const unknown = waited && unknownSendSince(account, permission.id, pressedAt);
        sent.current ||= unknown;
        if (on === null || unknown || !connected) stop();
        else await (control === "relay" ? turnOffByRelay(review) : turnOffByWallet(review, paying));
        // One that ended is let go, once the permission was read after it.
        await qc.invalidateQueries({ queryKey: sentQuery.queryKey });
        // This one may have taken the place of the earlier ones.
        if (grants.length > 0) await lookForGrants();
      });
    } finally {
      unsubscribe();
      // Read as off, its row is about to go. Otherwise the focus stays where the user takes it.
      pressed.current = qc.getQueryData(query.queryKey)?.on === false;
      setBusy(false);
    }
  }

  const txUrl = onItsWay ? explorerTxUrl(permission.chainId, onItsWay) : null;
  return (
    <li ref={li} tabIndex={noButton ? -1 : undefined} className={styles.permission} data-testid="authorization">
      <div className={styles.about}>
        <h3 className={styles.name}>{heading}</h3>
        {also ? <p className={styles.also}>{also}</p> : null}
        {twin ? (
          <p className={styles.text}>
            Collection <ShopContractLink name={shortAddress(permission.contractAddress)} href={explorerAddressUrl(permission.chainId, permission.contractAddress)} />
          </p>
        ) : null}
        <p className={styles.text}>
          <ShopContractLink name={holderName(permission)} href={explorerAddressUrl(permission.chainId, permission.spenderAddress)} />
          {sameHolder ? <span className={styles.whole}> ({shortAddress(permission.spenderAddress)})</span> : null} on {network}
        </p>
        <p className={styles.text}>
          <WithMana text={text.what} chainId={permission.chainId} />
        </p>
        {control === "none" || off ? null : <p className={styles.text}>If you turn it off, {text.off}</p>}
        {control === "wallet" && permission.chainId !== settlementChainId() ? <p className={styles.text}>Turning it off has an Ethereum network fee, paid in ETH.</p> : null}
        {grants.length > 0 && (off || !onItsWay) ? (
          <Alert className={styles.failed} tone="warning" data-testid="authorization-may-come-back">
            {off ? OFF_FOR_NOW : MAY_COME_BACK}
          </Alert>
        ) : null}
        {off ? null : onItsWay && !busy ? (
          <Alert className={styles.failed} tone="error" action={txUrl ? <ShopContractLink name="View transaction" href={txUrl} /> : undefined}>
            {UNKNOWN}
          </Alert>
        ) : error?.pays && choosing ? (
          <PayFeeAlert
            testId="authorization-pays"
            className={styles.failed}
            chainId={permission.chainId}
            offer={error.pays}
            unavailable="Turning this off with no network fee isn't available right now, and nothing was sent."
            onLater={() => setError(null)}
            onFails={() => setError({ text: `That didn't go through. ${CANT_COMPLETE} Nothing was sent.` })}
            onEnds={() => setError(null)}
            send={(from) => void turnOff(from)}
          />
        ) : error && !(error.switchTo && wallet.chainId === error.switchTo) ? (
          <Alert
            className={styles.failed}
            tone={error.tone ?? "error"}
            action={
              error.switchTo ? (
                <Button variant="inline" onClick={() => void wallet.switchTo(error.switchTo!)} disabled={wallet.pendingChainId != null}>
                  <span className={styles.switchLabel}>Switch to {chainLabel(error.switchTo)}</span>
                </Button>
              ) : error.signIn && wallet.host?.onSwitchAccount ? (
                // The sign-in here can still look good to the login page, which would send it straight back: it ends first.
                <Button variant="inline" onClick={() => wallet.host?.onSwitchAccount?.()}>
                  <span className={styles.switchLabel}>Sign in</span>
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
        ) : noButton ? null : (
          // Busy or with one on its way, it takes no press but keeps the focus, which a disabled one would lose.
          <Button ref={turnOffButton} variant="secondary" size="sm" loading={busy} aria-disabled={onItsWay !== null || undefined} aria-label={`Turn off ${named}`} onClick={() => void turnOff()}>
            Turn off
          </Button>
        )}
        <p className={styles.progress} role="status">
          {busy ? (asking ? "Confirm it in your wallet" : "Turning it off…") : null}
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
    queryKey: ["private", account, "shop-held-collections"],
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
    queryKey: ["private", account, "shop-sold-collections"],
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
  const { data: open = {} } = useQuery({ ...openGrantsQuery(all, account ?? "", services.reader), enabled: !!account });
  const on = all.flatMap((permission, i) => {
    const state = states[i]?.data;
    const grants = open[permission.id] ?? [];
    return state && (state.on || grants.length > 0) ? [{ permission, state, grants }] : [];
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
    all,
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

/**
 * Says which of the listed permissions went off, whoever turned it off and however the page found out. The focus moves to
 * `intro` only when it went with the row (`hadFocus`), never from where the user is by then.
 */
function useTurnedOff(account: string | null, rows: Row[], intro: RefObject<HTMLElement | null>) {
  const qc = useQueryClient();
  const hadFocus = useRef(false);
  const last = useRef({ account, rows });
  const [turnedOff, setTurnedOff] = useState("");
  useLayoutEffect(() => {
    const before = last.current;
    last.current = { account, rows };
    const focus = hadFocus.current;
    hadFocus.current = false;
    if (!account || before.account !== account) return;
    // One can also go because its collection isn't held any more.
    const off = before.rows.filter(({ permission: { id } }) => !rows.some((row) => row.permission.id === id) && qc.getQueryData<PermissionState>(permissionKeys.state(account, id))?.on === false);
    if (off.length === 0) return;
    setTurnedOff(`Turned off: ${off.map(({ named }) => named).join("; ")}.`);
    if (focus) intro.current?.focus();
  });
  return { turnedOff, hadFocus };
}

function SettingsScreen() {
  const wallet = useShopWallet();
  const account = wallet.account;
  const kind = wallet.host?.walletKind ?? null;
  const pol = settlementChainId();
  const controlOf = ({ chainId }: Permission): Control => (showsWalletConfirmations(kind) ? "wallet" : kind === "managed" && chainId === pol ? "relay" : "none");
  const { all, on, names, offline, checking, failed, cut, retry } = usePermissions(account);
  const listed = on.map(({ permission, state, grants }) => {
    const row = (title: string, heading: ReactNode, twin = false) => {
      const about = twin ? `${title} (${shortAddress(permission.contractAddress)})` : title;
      return { permission, heading, twin, off: !state.on, grants, names: (holder: string) => `${about}, ${holder} on ${chainLabel(permission.chainId)}` };
    };
    if (state.amount === 0n) return row("MANA", <WithMana text="MANA" chainId={permission.chainId} />);
    if (state.amount !== null) return row(limitText(state.amount), <WithMana text={limitText(state.amount)} chainId={permission.chainId} />);
    const property = propertyName(permission);
    if (property) return row(`All your ${property}`, <PropertyTitle name={property} />);
    const contract = permission.contractAddress;
    const name = names.get(contract) ?? shortAddress(contract);
    const twin = [...names.values()].filter((other) => other.trim().toLowerCase() === name.trim().toLowerCase()).length > 1;
    return row(`All your items in ${name}`, <CollectionTitle contract={contract} name={name} />, twin);
  });
  const rows = listed.map(({ names: naming, ...row }): Row => {
    const holder = holderName(row.permission);
    // The Credits contracts share a name: two with the same limit are told apart by their address.
    const sameHolder = listed.filter((other) => other.names(holderName(other.permission)) === naming(holder)).length > 1;
    return { ...row, sameHolder, named: naming(sameHolder ? `${holder} (${shortAddress(row.permission.spenderAddress)})` : holder) };
  });
  const intro = useRef<HTMLDivElement>(null);
  const { turnedOff, hadFocus } = useTurnedOff(account, rows, intro);

  if (!account) {
    return (
      <div data-testid="settings-signed-out">
        <MarketSignIn />
      </div>
    );
  }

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
              {/* A wallet's goes through the relay, or from the wallet itself once its owner chooses to pay. */}
              {showsWalletConfirmations(kind) ? "Turning one off on Polygon is usually free; if it isn't, you choose whether to pay the network fee." : "Turning one off on Polygon is free."}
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
            const group = rows.filter(({ permission }) => actionOf(permission) === action);
            return group.length === 0 ? null : (
              <section key={action} className={styles.group} aria-labelledby={`shop-settings-${action}`}>
                <h2 id={`shop-settings-${action}`} className={styles.groupTitle}>
                  {ACTIONS[action]}
                </h2>
                <ul className={styles.list}>
                  {/* What a row says of its wallet goes with the sign-in it was for. */}
                  {group.map((row) => (
                    <PermissionRow key={`${account}:${controlOf(row.permission)}:${row.permission.id}:${row.grants.length > 0}`} {...row} account={account} control={controlOf(row.permission)} hadFocus={hadFocus} all={all} />
                  ))}
                </ul>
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
