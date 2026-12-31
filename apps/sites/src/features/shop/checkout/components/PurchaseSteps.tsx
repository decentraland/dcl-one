// Authorize and Buy, in the dialog of a purchase with MANA (the cart's, Buy now's) whose contract may not take the MANA yet.
// The buyer presses Authorize, since wallets answer only a press, and the purchase then goes on by itself: the dialog stays
// on its second step until the payment ends. A wallet confirms each of the two; an email account signs both in the page.

import { useEffect, useRef, useState, type ReactNode } from "react";

import { Alert, Button, ShopAuthorizeSteps, ShopManaText } from "@dcl/one-ui";
import { contractAt } from "@dcl/one-ui/apps/shop/checkout/chain/contracts";
import { isGaslessUnavailable, provedNotSent } from "@dcl/one-ui/apps/shop/checkout/chain/metatx";
import { TxPendingError, wasRefusedBeforeWallet } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import {
  ExactGrantUnavailableError,
  GrantCancelledError,
  GrantInProgressElsewhereError,
  GrantNotInEffectError,
  GrantNotRecordedError,
  GrantReviewError,
  GrantUncheckedError,
  isAuthorizationPending,
  type ShopAuthorization,
} from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { AllowanceUnreadError, DirectGrantInFlightError, DirectGrantRecordError, DirectGrantUnsettledError, NetworkFeeError } from "@dcl/one-ui/apps/shop/checkout/lib/directGrant";
import { explorerAddressUrl } from "@shop/checkout/chain/explorer";
import { AttemptOpenError, type Exit } from "@shop/checkout/chain/attempts";
import { answersWarning } from "@shop/checkout/lib/last-try";
import { groupInFlight, groupSent } from "@shop/cart/machine";
import type { CartGroup } from "@shop/cart/partition";
import { friendlyError, isRejection, relayWaitText } from "@shop/checkout/lib/errors";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import type { GroupProgress } from "@shop/model/purchase";
import { shopPath } from "@shop/route-pages";
import { manaNetworkOf, unconfirmedText } from "../../market/components/kit";
import { TRY_AGAIN_TITLE, TryAgainBody } from "../../market/components/tryAgain";
import { PayFeeBody, payOffer, type PayOffer } from "../../market/components/payFee";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import accessibility from "../../ShopAccessibility.module.css";
import type { PendingApproval } from "../useCheckout";

export type AuthorizationAsked = {
  /** The request itself: another one starts again with nothing pressed. */
  id: object;
  /** The payment that waits for it. */
  payment: string;
  auth: ShopAuthorization;
  /** The wallet allows `amount` and no more. Otherwise `amount` is what this payment takes, and later ones are allowed too. */
  exact: boolean;
  amount: ManaWei;
  /** Which one it is, of the contracts the payment needs authorized. */
  count?: { number: number; total: number };
  /** What the payment buys, and for how much. */
  name: string;
  price: ReactNode;
  /** Asks the wallet, inside the press. Throws when it doesn't go through. `exit`: the one retry chosen after its warning. */
  grant(exit?: Exit, paying?: Eip1193Provider): Promise<void>;
  onAuthorized(): void;
  onCancel(): void;
};

/** What a checkout asks to be authorized: for the payment of one item, by its name, or of several. */
export function authorizationOf(approval: PendingApproval, groups: readonly CartGroup[], nameOf: (lineId: string) => string | undefined): AuthorizationAsked {
  const { auth, direct, index, keyId, requiredWei, total: contracts } = approval.request;
  const group = groups.find((g) => g.keyId === keyId);
  const total = group?.total.method === "mana" ? group.total.amount : (requiredWei as ManaWei);
  const name = (group?.units === 1 ? nameOf(group.lineIds[0]!) : undefined) ?? (group ? `${group.units} items` : "your items");
  return {
    id: approval,
    payment: keyId,
    auth,
    exact: !!direct,
    amount: direct ? (requiredWei as ManaWei) : total,
    count: { number: index, total: contracts },
    name,
    price: <ShopManaText network={manaNetworkOf(auth.chainId)} amount={formatMana(total, { group: true })} />,
    grant: approval.grant,
    onAuthorized: () => approval.resolve(true),
    onCancel: () => approval.resolve(false),
  };
}

/** The failures that say themselves what happened. */
const SAID = [
  AllowanceUnreadError,
  DirectGrantInFlightError,
  DirectGrantRecordError,
  DirectGrantUnsettledError,
  ExactGrantUnavailableError,
  GrantCancelledError,
  GrantInProgressElsewhereError,
  GrantNotInEffectError,
  GrantNotRecordedError,
  GrantReviewError,
  GrantUncheckedError,
  NetworkFeeError,
];

/** Why a press didn't go through. A `warning` is one that may still confirm. */
type Unanswered = { tone: "error" | "warning"; text: string };

const NOT_AUTHORIZED = "The authorization didn't go through. Try again.";

/** The relay had it, and its answer was lost: it may still go through. Pressed again, the same one is asked for in its place. */
const unanswered = (e: unknown): boolean => isGaslessUnavailable(e) && !provedNotSent(e);

/** Still confirming, here or in another window: not known to have failed. One whose review is old sent nothing. */
const stillConfirming = (e: unknown): boolean => (isAuthorizationPending(e) && !(e instanceof GrantReviewError)) || e instanceof TxPendingError;

function whyNot(e: unknown, chainId: number, managed: boolean): string {
  // The page itself stopped it, or its own check did: not the buyer in the wallet.
  if (wasRefusedBeforeWallet(e) || SAID.some((kind) => e instanceof kind)) return (e as Error).message;
  if (unanswered(e)) return unconfirmedText(relayWaitText(e));
  // An email account has no wallet to decline in.
  if (isRejection(e)) return managed ? NOT_AUTHORIZED : "You declined the authorization in your wallet.";
  if (stillConfirming(e)) return `Your MANA authorization is still confirming on ${chainLabel(chainId)}. Press Authorize again in a moment to check it.`;
  return friendlyError(e, NOT_AUTHORIZED, { inApp: managed });
}

/** The step on screen. `busy`: nothing closes the dialog. */
export type PurchaseSteps = { asked: AuthorizationAsked; busy: boolean } & (
  | { at: "authorize"; error: Unanswered | null; authorize(): void; /** An earlier try may still go through beside another: what `again` chooses, for this request alone. */ warned: Exit | null; again(): void; /** The relay turned it down: what `pay` sends from the wallet. */ pays: PayOffer | null; pay(from: Eip1193Provider): void; fails(error: unknown): void; unwarn(): void }
  | { at: "buy" }
);

/** The retry that `e` leaves to choose. One only the relay may still run takes none: pressed again, it is asked for in that one's place. */
const choiceOf = (e: unknown): Exit | null => (e instanceof AttemptOpenError && e.routes.includes("wallet") ? (e.exit ?? null) : null);

/** The dialog's title while `steps` are on it. */
export const stepsTitle = (steps: PurchaseSteps): string => (steps.at === "authorize" && steps.warned ? TRY_AGAIN_TITLE : PURCHASE_STEPS_TITLE);

type Press = { id: object | null; busy: boolean; error: Unanswered | null; warned?: { exit: Exit; since: number }; pays?: PayOffer };
const NO_PRESS: Press = { id: null, busy: false, error: null };

/**
 * The steps of the payment under way, or null while it needs none. `asked`: what waits to be authorized. `paying`: whether
 * the payment of an authorization already given is still under way. `managed`: an email account's.
 */
export function usePurchaseSteps(asked: AuthorizationAsked | null, paying: (given: AuthorizationAsked) => boolean, managed: boolean): PurchaseSteps | null {
  const [press, setPress] = useState<Press>(NO_PRESS);
  const [given, setGiven] = useState<AuthorizationAsked | null>(null);
  const over = given !== null && !paying(given);
  useEffect(() => {
    if (over) setGiven(null);
  }, [over]);
  /** The request being asked for: a second press of it, before the first is drawn, asks for nothing. */
  const asking = useRef<object | null>(null);
  // The wallet may answer much later: what follows is what is asked then, and nothing once this request is gone.
  const latest = useRef<AuthorizationAsked | null>(null);
  useEffect(() => {
    latest.current = asked;
    return () => {
      latest.current = null;
    };
  });

  if (asked) {
    const pressed = press.id === asked.id;
    const warned = pressed && !press.busy ? press.warned : undefined;
    const pays = (pressed && !press.busy && press.pays) || null;
    const failed = (e: unknown): Unanswered => ({ tone: stillConfirming(e) || unanswered(e) ? "warning" : "error", text: whyNot(e, asked.auth.chainId, managed) });
    const authorize = async (exit?: Exit, paying?: Eip1193Provider) => {
      if (asking.current === asked.id) return;
      asking.current = asked.id;
      setPress({ id: asked.id, busy: true, error: null });
      let error: Unanswered | null = null;
      let choice: Exit | null = null;
      let offer: PayOffer | null = null;
      try {
        await (paying ? asked.grant(exit, paying) : asked.grant(exit));
      } catch (e) {
        choice = managed ? null : choiceOf(e);
        // An exact one goes through the relay or not at all.
        offer = managed || asked.exact ? null : payOffer(e, { unsigned: true });
        error = failed(e);
      }
      if (asking.current === asked.id) asking.current = null;
      const now = latest.current;
      if (now?.id !== asked.id) return;
      if (error !== null) {
        setPress(choice ? { id: asked.id, busy: false, error: null, warned: { exit: choice, since: Date.now() } } : offer ? { id: asked.id, busy: false, error: null, pays: offer } : { id: asked.id, busy: false, error });
        return;
      }
      setGiven(now);
      setPress(NO_PRESS);
      now.onAuthorized();
    };
    return {
      at: "authorize",
      asked,
      busy: pressed && press.busy,
      error: pressed ? press.error : null,
      authorize: () => void authorize(),
      warned: warned?.exit ?? null,
      again: () => void (warned && answersWarning(warned.since) && authorize(warned.exit)),
      pays,
      pay: (from) => void (pays && authorize(pays.call.exit, from)),
      fails: (e) => setPress({ id: asked.id, busy: false, error: failed(e) }),
      unwarn: () => setPress(NO_PRESS),
    };
  }
  return given && !over ? { at: "buy", asked: given, busy: true } : null;
}

/**
 * Whether the payment is on its way: it has a hash, or its signature went to the relay. A wallet that is asked to send it
 * may still be waiting for the buyer.
 */
export const paymentSent = (group: GroupProgress): boolean => groupSent(group) || (groupInFlight(group) && !!group.payment);

const PURCHASE_STEPS_TITLE = "Complete your purchase";

/** `sent`: the payment went out. `managed`: an email account, which has no wallet to confirm in. */
export function PurchaseStepsBody({ steps, sent, managed }: { steps: PurchaseSteps; sent: boolean; managed: boolean }) {
  const { auth, amount, count, exact, name, price } = steps.asked;
  const chain = chainLabel(auth.chainId);
  const contract = contractAt(auth.chainId, auth.spenderAddress);
  const shared = { label: "Your purchase's steps", action: "Buy", settingsHref: shopPath("settings") };
  if (steps.at === "buy") {
    const next = sent ? "Your purchase was sent:" : managed ? "Buying" : "Now confirm the purchase in your wallet:";
    return (
      <>
        <ShopAuthorizeSteps
          {...shared}
          at="action"
          title={`Buy ${name}`}
          lead={<>MANA authorized. {next} {name} for {price}.</>}
          unless="buy"
          // Its message is all that is read out as it comes, so it says there what the lead says to do in the wallet.
          busy={
            sent ? (
              "Waiting for the transaction to confirm…"
            ) : managed ? (
              "Preparing your purchase…"
            ) : (
              <><span className={accessibility.visuallyHidden}>Confirm the purchase in your wallet… </span>Waiting for your wallet…</>
            )
          }
        />
        <Button type="button" size="xl" viewport="responsive" loading>
          Buy
        </Button>
      </>
    );
  }
  const authorizes = (
    <ShopAuthorizeSteps
      {...shared}
      at="authorize"
      plain={!!(steps.warned || steps.pays || steps.error)}
      permission={{
        of: "mana",
        network: manaNetworkOf(auth.chainId),
        // No purchase reaches this step off the relay's chain yet. One that does has more to say: how many approvals the wallet asks
        // for (`DirectApproval`'s `replaces` and `heldClearing`, `grantDirect`'s `onLeg`), and why the amount is above the price
        // (`usdPegged`).
        ...(exact ? { for: "purchase" } : { for: "purchases", count }),
        total: formatMana(amount, { group: true }),
        contract: { name: contract?.displayName ?? contract?.name ?? auth.spenderAddress, href: explorerAddressUrl(auth.chainId, auth.spenderAddress) ?? undefined },
        chain,
        networkFee: !isPolygon(auth.chainId),
      }}
      busy={steps.busy ? (managed ? "Authorizing your MANA. The purchase comes next." : `Authorize it in your wallet, then wait for ${chain} to confirm it. The purchase comes next.`) : undefined}
      status={steps.error ? <Alert tone={steps.error.tone} role="alert" data-testid="authorize-step-error">{steps.error.text}</Alert> : undefined}
    />
  );
  if (steps.pays)
    return (
      <>
        {authorizes}
        <PayFeeBody
          testId="authorize-step-pays"
          chainId={auth.chainId}
          offer={steps.pays}
          unavailable="Authorizing your MANA with no network fee isn't available right now, and nothing was sent."
          onLater={steps.asked.onCancel}
          onFails={steps.fails}
          onEnds={steps.unwarn}
          send={steps.pay}
        >
          {null}
        </PayFeeBody>
      </>
    );
  if (steps.warned)
    return (
      <>
        {authorizes}
        <TryAgainBody testId="authorize-step-warned" check={exact ? "exact" : "any"} exit={steps.warned} chainId={auth.chainId} onClose={steps.asked.onCancel} onRetry={steps.again} onEnds={steps.unwarn}>
          {null}
        </TryAgainBody>
      </>
    );
  return (
    <>
      {authorizes}
      <Button type="button" size="xl" viewport="responsive" loading={steps.busy} onClick={steps.authorize} data-testid="authorize-step-action">
        Authorize
      </Button>
    </>
  );
}
