import { useCallback, useEffect, useState } from 'react';

import { useDispatch, useSelector } from '#store';
import { actions } from '/@/modules/store/creatorFund';
import type { TranslationPath } from '/@/modules/store/translation/types';

export const SEND_FAILED: TranslationPath = 'earn.errors.generic';

export const NO_ACTIVE_PLACE: TranslationPath = 'earn.joined.payouts.contact.unavailable';

export const DAILY_LIMIT: TranslationPath = 'earn.joined.payouts.verify.daily_limit';

export const SEND_SOON: TranslationPath = 'earn.joined.payouts.verify.send_soon';

const DAILY_LIMIT_CUTOFF_MS = 10 * 60_000;

/** Whether two addresses are one to the service, which ignores case. */
export const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function useSendCode() {
  const dispatch = useDispatch();
  return useCallback(async (): Promise<TranslationPath | null> => {
    const result = await dispatch(actions.sendEmailVerification());
    if (!actions.sendEmailVerification.rejected.match(result)) return null;
    const failure = result.payload;
    if (failure?.status === 429) {
      const reopensAt = Date.parse(failure.body?.resend_available_at ?? '');
      if (Number.isNaN(reopensAt)) return SEND_FAILED;
      return reopensAt - Date.now() > DAILY_LIMIT_CUTOFF_MS ? DAILY_LIMIT : SEND_SOON;
    }
    if (failure?.body?.error === 'no_active_place') {
      void dispatch(actions.fetchHasActivePlace());
      return NO_ACTIVE_PLACE;
    }
    return SEND_FAILED;
  }, [dispatch]);
}

export function useLastCode() {
  const verification = useSelector(state => state.creatorFund.emailVerification);
  return {
    email: verification.data?.email,
    cooling: () =>
      verification.status === 'succeeded' &&
      !!verification.data &&
      Date.parse(verification.data.resend_available_at) > Date.now(),
  };
}

function useResendAt() {
  const verification = useSelector(state => state.creatorFund.emailVerification);
  if (verification.status === 'loading') return Infinity;
  const held =
    verification.failure?.body?.resend_available_at ?? verification.data?.resend_available_at;
  return held ? Date.parse(held) : null;
}

/**
 * Whether a resend is still held by the last send's answer. Wakes when the hold ends, and re-arms on each wake that still
 * finds the hold, since a timer can fire a millisecond early.
 */
export function useResendHeld() {
  const resendAt = useResendAt();
  const [wakes, wake] = useState(0);
  const held = resendAt !== null && resendAt > Date.now();
  useEffect(() => {
    if (!held || resendAt === null || !Number.isFinite(resendAt)) return;
    const timer = setTimeout(() => wake(count => count + 1), resendAt - Date.now());
    return () => clearTimeout(timer);
  }, [held, resendAt, wakes]);
  return held;
}
