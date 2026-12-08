import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";

import type { authApiClient } from "./auth-api-client";
import type { SignatureDelivery } from "./auth-credits-views";
import { ownSubmission, submissionOwner, type OwnerView, type SubmissionOwner } from "./auth-relayed-owner";
import {
  asSettled,
  awaitRelayedSubmission,
  claimRelayedAnswer,
  markRelayedSubmissionDelivered,
  readRelayedSubmission,
  type Ending,
  type SettledSubmission,
  type Settlement,
  type SubmissionClaim,
  type SubmissionOutcome,
} from "./auth-relayed-submissions";
import { awaitRelaySettled, RELAY_POST_DEADLINE_MS } from "./auth-request-relay";
import type { ReadyRequest, RelayView } from "./auth-request-recovery";
import type { TransactionRoute } from "./auth-request-route";
import { failureCode } from "./auth-request-signer";
import type { MetaTransactionError } from "@/data/lib/creators/chain/metaTransaction";

export type SubmissionPhase =
  | "ready"
  | "error"
  | "done"
  | "denied"
  | "fulfilled"
  | "unconfirmed"
  | "submitting_elsewhere"
  | "still_submitting"
  | "relaying_elsewhere"
  | "still_relaying_elsewhere"
  | "recovery_unavailable";

const SUBMISSION_UNCONFIRMED =
  "The transaction was signed and handed to Decentraland's relayer, but no answer says it wasn't sent, so it may still go through. Check the account's activity before trying again.";

const ANSWER_NOT_SENT_BUSY = "Another tab of this browser was busy with this request, so your answer wasn't sent. Try again in a moment.";

const ANSWER_NOT_RECORDED =
  "This browser couldn't keep a record of this answer, so the app wasn't told and nothing was sent. The request stays open until it expires; to answer it, try again from an up-to-date browser that allows this site to store data.";

/**
 * How long a page waits for another page of this browser submitting the request's relayed call: past the relayer's own
 * deadline, so a still-running page has recorded its answer by then.
 */
const SUBMITTER_WAIT_MS = RELAY_POST_DEADLINE_MS + 30_000;

const ENDING_PHASE: Record<Ending, SubmissionPhase> = { sent: "done", unknown: "unconfirmed", denied: "denied", failed: "error" };

export function unconfirmedOutcome(err: MetaTransactionError | null): SubmissionOutcome {
  const diagnostic = err && err.cause === undefined ? ` The relayer answered ${err.code}: ${err.message}` : "";
  return { error: { code: failureCode(err), message: `${SUBMISSION_UNCONFIRMED}${diagnostic}` } };
}

type RelayedSubmissionInput = {
  id: string;
  authApi: ReturnType<typeof authApiClient>;
  request: ReadyRequest | null;
  route: TransactionRoute | null;
  mountedRef: MutableRefObject<boolean>;
  onPhase: (phase: SubmissionPhase, error?: string) => void;
  onLookAgain: () => void;
};

export function useRelayedSubmission({
  id,
  authApi,
  request,
  route,
  mountedRef,
  onPhase,
  onLookAgain,
}: RelayedSubmissionInput) {
  const [delivery, setDelivery] = useState<SignatureDelivery>("delivering");

  const onPhaseRef = useRef(onPhase);
  useEffect(() => {
    onPhaseRef.current = onPhase;
  }, [onPhase]);
  const moveTo = useCallback((phase: SubmissionPhase, error?: string) => onPhaseRef.current(phase, error), []);

  const [owned, setOwned] = useState<{ owner: SubmissionOwner; adopted: boolean } | null>(null);
  const claimedRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      claimedRef.current?.();
      claimedRef.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!owned) return;
    const { owner, adopted } = owned;
    const follow = (view: OwnerView) => {
      setDelivery(view.delivery === "delivered" ? "delivered" : view.delivery === "failed" ? "failed" : "delivering");
      if (!adopted) return;
      if (view.abandoned === "answered") {
        moveTo("fulfilled");
        return;
      }
      if (view.abandoned) {
        onLookAgain();
        return;
      }
      if (!view.settlement) {
        moveTo("submitting_elsewhere");
        return;
      }
      const { outcome, ending } = view.settlement;
      moveTo(ENDING_PHASE[ending], ending === "failed" && "error" in outcome ? outcome.error.message : undefined);
    };
    follow(owner.view());
    const unsubscribe = owner.subscribe(follow);
    claimedRef.current?.();
    claimedRef.current = null;
    return unsubscribe;
  }, [owned, moveTo, onLookAgain]);

  const own = useCallback(
    (claim: SubmissionClaim, sender: string) => {
      const owner = ownSubmission(id, claim, sender, (to, outcome) => authApi.deliverOutcome(id, { sender: to, ...outcome }));
      if (mountedRef.current) {
        claimedRef.current?.();
        claimedRef.current = owner.subscribe(() => {});
        setOwned({ owner, adopted: false });
      }
      return owner;
    },
    [authApi, id, mountedRef],
  );

  const deliverSubmission = useCallback(
    async (sender: string, { outcome, ending }: Settlement) => {
      setDelivery("delivering");
      const delivered = await authApi.deliverOutcome(id, { sender, ...outcome });
      if (delivered) markRelayedSubmissionDelivered(id, { outcome, ending });
      if (mountedRef.current) setDelivery(delivered ? "delivered" : "failed");
    },
    [authApi, id, mountedRef],
  );

  const showSubmission = useCallback(
    async (submission: SettledSubmission, fallbackSender: string) => {
      const { outcome, ending } = submission;
      moveTo(ENDING_PHASE[ending], ending === "failed" && "error" in outcome ? outcome.error.message : undefined);
      if (submission.delivered) {
        setDelivery("delivered");
        return;
      }
      await deliverSubmission(submission.sender || fallbackSender, { outcome, ending });
    },
    [deliverSubmission, moveTo],
  );

  const followSubmission = useCallback(
    async (fallbackSender: string) => {
      const mine = submissionOwner(id);
      if (mine) {
        setOwned((current) => (current?.owner === mine ? current : { owner: mine, adopted: true }));
        return;
      }
      const recorded = readRelayedSubmission(id);
      const known = recorded && asSettled(recorded);
      if (known) {
        await showSubmission(known, fallbackSender);
        return;
      }
      moveTo("submitting_elsewhere");
      const settled = await awaitRelayedSubmission(id, SUBMITTER_WAIT_MS, unconfirmedOutcome(null));
      if (!mountedRef.current) return;
      if (settled === "pending") {
        moveTo("still_submitting");
        return;
      }
      if (settled === "delivered") {
        moveTo("fulfilled");
        return;
      }
      if (settled === "unrecoverable") {
        moveTo("recovery_unavailable");
        return;
      }
      if (!settled) {
        onLookAgain();
        return;
      }
      await showSubmission(settled, fallbackSender);
    },
    [showSubmission, onLookAgain, id, mountedRef, moveTo],
  );

  const followingRelayRef = useRef(false);
  const followAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => followAbortRef.current?.abort(), []);
  const followRelay = useCallback(
    async (relay: RelayView) => {
      if (!mountedRef.current) return;
      followingRelayRef.current = true;
      setDelivery("delivered");
      if (relay.state === "sent") {
        moveTo("done");
        return;
      }
      if (relay.state === "unknown") {
        moveTo("unconfirmed");
        return;
      }
      moveTo("relaying_elsewhere");
      followAbortRef.current?.abort();
      const follow = new AbortController();
      followAbortRef.current = follow;
      const settled = await awaitRelaySettled(id, authApi.loadRequest, { signal: follow.signal });
      if (!mountedRef.current || follow.signal.aborted) return;
      switch (settled.kind) {
        case "sent":
          moveTo("done");
          return;
        case "unknown":
          moveTo("unconfirmed");
          return;
        case "fulfilled":
          moveTo("fulfilled");
          return;
        case "released":
          followingRelayRef.current = false;
          onLookAgain();
          return;
        case "pending":
          moveTo("still_relaying_elsewhere");
      }
    },
    [authApi, id, mountedRef, moveTo, onLookAgain],
  );

  const directAnswerRef = useRef<{ sender: string; result: unknown } | null>(null);
  const keepDirectAnswer = useCallback((answer: { sender: string; result: unknown }) => {
    directAnswerRef.current = answer;
  }, []);
  const deliverDirectAnswer = useCallback(async () => {
    const answer = directAnswerRef.current;
    if (!answer) return;
    setDelivery("delivering");
    const delivered = await authApi.deliverOutcome(id, answer);
    if (mountedRef.current) setDelivery(delivered ? "delivered" : "failed");
  }, [authApi, id, mountedRef]);

  const onFollowSubmission = useCallback(() => {
    if (followingRelayRef.current) {
      void followRelay({ state: "in_flight" });
      return;
    }
    if (directAnswerRef.current) {
      void deliverDirectAnswer();
      return;
    }
    const owner = owned?.owner;
    if (owner?.view().settlement) {
      owner.deliver();
      return;
    }
    void followSubmission(request?.sender ?? "");
  }, [owned, followSubmission, followRelay, request, deliverDirectAnswer]);

  const answerRequest = useCallback(
    async (sender: string, answer: Settlement, show: () => void) => {
      if (route?.kind !== "relayed" || !request) {
        await authApi.reportOutcome(id, { sender, ...answer.outcome });
        show();
        return;
      }
      const claim = await claimRelayedAnswer(id, sender, Date.parse(request.expiration));
      if (claim === "taken") {
        if (!readRelayedSubmission(id)) {
          moveTo("ready", ANSWER_NOT_SENT_BUSY);
          return;
        }
        await followSubmission(sender);
        return;
      }
      if (claim === "unrecorded") {
        moveTo("error", ANSWER_NOT_RECORDED);
        return;
      }
      const owner = own(claim, sender);
      show();
      owner.settle(answer);
    },
    [route, request, authApi, id, followSubmission, own, moveTo],
  );

  const markDelivering = useCallback(() => setDelivery("delivering"), []);
  const markDeliveryFailed = useCallback(() => setDelivery("failed"), []);

  return {
    delivery,
    markDelivering,
    markDeliveryFailed,
    own,
    followSubmission,
    followRelay,
    answerRequest,
    keepDirectAnswer,
    deliverDirectAnswer,
    onFollowSubmission,
  };
}
