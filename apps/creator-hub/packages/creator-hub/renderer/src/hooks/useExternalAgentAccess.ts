import { useEffect } from 'react';

import { ai } from '#preload';
import { actions as snackbarActions } from '/@/modules/store/snackbar';
import { createCustomNotification } from '/@/modules/store/snackbar/utils';
import { useDispatch } from '#store';

// One id, so repeated requests replace the notice instead of stacking copies of it.
export const EXTERNAL_AGENT_ACCESS_NOTICE_ID = 'external-agent-access';

export function useExternalAgentAccess() {
  const dispatch = useDispatch();

  useEffect(() => {
    let cancelled = false;
    const check = () => {
      void ai.takeExternalAccessRequest().then(
        requested => {
          if (cancelled || !requested) return;
          dispatch(
            snackbarActions.pushSnackbar(
              createCustomNotification(
                { type: 'external-agent-access' },
                { duration: 0, requestId: EXTERNAL_AGENT_ACCESS_NOTICE_ID },
              ),
            ),
          );
        },
        () => {},
      );
    };
    check();
    const { cleanup } = ai.onExternalAccessRequested(check);
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [dispatch]);
}
