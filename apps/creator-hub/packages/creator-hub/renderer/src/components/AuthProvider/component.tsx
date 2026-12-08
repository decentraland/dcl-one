import React, { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { captureException, setUser } from '@sentry/electron/renderer';
import { ChainId, type Avatar } from '@dcl/schemas';
import { useDispatch, useSelector } from '#store';
import { analytics, auth, misc } from '#preload';
import { config } from '/@/config';
import { AuthServerProvider, SignInError } from '/@/lib/auth';
import { Profiles } from '/@/lib/profile';
import { accountChanged } from '/@/modules/store/account';
import { fetchTiles } from '/@/modules/store/land';
import { fetchAllManagedProjectsData } from '/@/modules/store/management';
import { actions as ensActions } from '/@/modules/store/ens';
import { actions as creatorFundActions } from '/@/modules/store/creatorFund';
import { FeatureFlag } from '/@/modules/store/featureFlags';
import { identify } from '/@/modules/store/analytics';
import { AuthContext } from '/@/contexts/AuthContext';
import { isNavigatorOnline } from '/@/lib/connection';
import { useSnackbar } from '/@/hooks/useSnackbar';
import { t } from '/@/modules/store/translation/utils';

AuthServerProvider.setAuthServerUrl(config.get('AUTH_SERVER_URL'));
AuthServerProvider.setIdentityFetcher(misc.fetchAuthIdentity);
AuthServerProvider.setAuthDappUrl(config.get('AUTH_DAPP_URL'));

const DEFAULT_CHAIN_ID: ChainId = (Number(config.get('CHAIN_ID')) ||
  ChainId.ETHEREUM_MAINNET) as ChainId;

export const provider = new AuthServerProvider();

const MAX_SIGNIN_ATTEMPTS = 3;

function signInErrorMessage(error: unknown): string {
  if (error instanceof SignInError) {
    switch (error.reason) {
      case 'not_found':
        return t('sign_in.errors.identity_not_found');
      case 'expired':
        return t('sign_in.errors.identity_expired');
      case 'network':
        return t('sign_in.errors.network_mismatch');
      case 'verifier':
        return t('sign_in.errors.verifier_mismatch');
    }
  }
  return t('sign_in.errors.failed');
}

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { pushGeneric } = useSnackbar();
  const signInAttemptCountRef = useRef<number>(0);
  const deepLinkCleanupRef = useRef<(() => void) | null>(null);
  const requestIdRef = useRef<string | null>(null);
  const verifierRef = useRef<string | null>(null);

  const [wallet, setWalletState] = useState<string>();
  const [avatar, setAvatar] = useState<Avatar>();
  const [isSignedIn, setIsSignedIn] = useState(false);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [chainId, setChainId] = useState<ChainId>(DEFAULT_CHAIN_ID);

  const walletRef = useRef<string>();
  const setWallet = useCallback(
    (next: string | undefined) => {
      if (next === walletRef.current) return;
      walletRef.current = next;
      dispatch(accountChanged());
      setWalletState(next);
    },
    [dispatch],
  );

  const fetchAvatar = useCallback(async (address: string) => {
    try {
      const profile = new Profiles();
      const avatar = await profile.fetchProfile(address);
      if (address === walletRef.current) setAvatar(avatar);
    } catch (error) {
      console.error(error);
    }
  }, []);

  const stopDeepLinkListener = useCallback(() => {
    deepLinkCleanupRef.current?.();
    deepLinkCleanupRef.current = null;
  }, []);

  const finishSignIn = useCallback(
    async (identityId: string, verifier: string) => {
      try {
        const signer = await AuthServerProvider.applyDeepLinkIdentity(identityId, verifier);
        setWallet(signer);
        setIsSignedIn(true);
        fetchAvatar(signer);
        signInAttemptCountRef.current = 0;
        void analytics.track('Sign In Completed', { method: 'deeplink' });
      } catch (error) {
        captureException(error, {
          tags: { source: 'auth', event: 'signin-deeplink' },
        });
        console.error('Signin error:', error);
        pushGeneric('error', signInErrorMessage(error));
      } finally {
        requestIdRef.current = null;
        verifierRef.current = null;
        setIsSigningIn(false);
        navigate(-1);
      }
    },
    [setWallet, fetchAvatar, navigate, pushGeneric],
  );

  const signIn = useCallback(async () => {
    void analytics.track('Sign In Action', { method: 'deeplink' });

    if (!isNavigatorOnline()) {
      void analytics.track('Sign In Blocked', { method: 'deeplink', reason: 'offline' });
      pushGeneric('error', t('connection.offline.message'));
      return;
    }

    if (signInAttemptCountRef.current >= MAX_SIGNIN_ATTEMPTS) {
      void analytics.track('Sign In Blocked', { method: 'deeplink', reason: 'max_attempts' });
      pushGeneric('error', t('sign_in.errors.max_attempts'));
      return;
    }

    try {
      signInAttemptCountRef.current += 1;
      setIsSigningIn(true);

      // The id is generated before listening so the correlation check below always
      // has something to compare against, however fast the deep link arrives.
      const { requestId, verifier } = await AuthServerProvider.createSignInRequest();
      requestIdRef.current = requestId;
      verifierRef.current = verifier;

      stopDeepLinkListener();
      const { cleanup } = auth.onDeepLinkSignIn(({ identityId, authRequestId }) => {
        // The dapp echoes back the id this attempt opened it with, and with no
        // server-side request left it is the only thing tying the returned
        // identity to this attempt: unchecked, any deep link arriving while the
        // listener is up would sign the user into whatever identity it names. A
        // link that does not match is dropped with the listener left up, so it
        // can neither complete nor cancel this attempt.
        if (
          !requestIdRef.current ||
          !verifierRef.current ||
          authRequestId !== requestIdRef.current
        ) {
          console.warn('Ignoring deep-link sign in: it does not belong to the sign in in progress');
          return;
        }
        stopDeepLinkListener();
        void finishSignIn(identityId, verifierRef.current);
      });
      deepLinkCleanupRef.current = cleanup;

      navigate('/sign-in');
      AuthServerProvider.openAuthDapp(requestId, true);
    } catch (error: any) {
      stopDeepLinkListener();
      requestIdRef.current = null;
      verifierRef.current = null;
      captureException(error, {
        tags: { source: 'auth', event: 'signin-init' },
      });
      console.error('Signin initialization error:', error);
      pushGeneric('error', t('sign_in.errors.init_failed'));
      setIsSigningIn(false);
    }
  }, [navigate, pushGeneric, finishSignIn, stopDeepLinkListener]);

  const cancelSignIn = useCallback(() => {
    stopDeepLinkListener();
    requestIdRef.current = null;
    verifierRef.current = null;
    setIsSigningIn(false);
  }, [stopDeepLinkListener]);

  const reopenSignInDapp = useCallback(() => {
    if (requestIdRef.current) {
      AuthServerProvider.openAuthDapp(requestIdRef.current, true);
    }
  }, []);

  const copySignInUrl = useCallback(async () => {
    if (!requestIdRef.current) return;
    void analytics.track('Sign In Copy URL Action', { method: 'deeplink' });
    const url = AuthServerProvider.getAuthDappUrl(requestIdRef.current, true);
    await misc.copyToClipboard(url);
    pushGeneric('success', t('snackbar.generic.url_copied'));
  }, [pushGeneric]);

  const signOut = useCallback(() => {
    void analytics.track('Sign Out Action', undefined);
    setWallet(undefined);
    setAvatar(undefined);
    setIsSignedIn(false);
    AuthServerProvider.deactivate();
  }, [setWallet]);

  const changeNetwork = useCallback(async (chainId: ChainId = DEFAULT_CHAIN_ID) => {
    try {
      await provider.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: Number(chainId).toString(16) }],
      });
      setChainId(chainId);
    } catch (error) {
      captureException(error, {
        tags: { source: 'auth', event: 'chain-switch' },
      });
      setChainId(DEFAULT_CHAIN_ID);
      console.error(error);
    }
  }, []);

  useEffect(() => {
    const hasValidIdentity = AuthServerProvider.hasValidIdentity();
    const connectedAccount = AuthServerProvider.getAccount();
    if (hasValidIdentity && connectedAccount) {
      setWallet(connectedAccount);
      setIsSignedIn(true);
      fetchAvatar(connectedAccount);
    }
  }, []);

  useEffect(() => {
    return () => stopDeepLinkListener();
  }, [stopDeepLinkListener]);

  useEffect(() => {
    if (!wallet) setUser(null);
    if (wallet && chainId) {
      dispatch(ensActions.setChainId(chainId));
      dispatch(fetchAllManagedProjectsData({ address: wallet }));
      dispatch(identify({ userId: wallet }));
      dispatch(fetchTiles());
      setUser({ id: wallet });
    }
  }, [wallet, chainId, dispatch]);

  const creatorFundEnabled = useSelector(
    state => state.featureFlags.flags[FeatureFlag.CREATOR_FUND] === true,
  );
  useEffect(() => {
    if (wallet && creatorFundEnabled) void dispatch(creatorFundActions.fetchEnrollment());
  }, [wallet, creatorFundEnabled, dispatch]);

  const payoutSetupNeeded = useSelector(
    state =>
      state.featureFlags.flags[FeatureFlag.CREATOR_FUND_PAYOUT] === true &&
      state.creatorFund.enrollment.data?.status === 'active',
  );
  const payoutWalletIdle = useSelector(state => state.creatorFund.payoutWallet.status === 'idle');
  const activePlaceIdle = useSelector(state => state.creatorFund.hasActivePlace.status === 'idle');
  useEffect(() => {
    if (!wallet || !payoutSetupNeeded) return;
    if (payoutWalletIdle) void dispatch(creatorFundActions.fetchPayoutWallet());
    if (activePlaceIdle) void dispatch(creatorFundActions.fetchHasActivePlace());
  }, [wallet, payoutSetupNeeded, payoutWalletIdle, activePlaceIdle, dispatch]);

  useEffect(() => {
    const handleOnline = () => {
      signInAttemptCountRef.current = 0;
    };

    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, []);

  useEffect(() => {
    const resetInterval = setInterval(
      () => {
        if (signInAttemptCountRef.current > 0) {
          signInAttemptCountRef.current = 0;
        }
      },
      5 * 60 * 1000,
    );

    return () => clearInterval(resetInterval);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        wallet,
        avatar,
        chainId,
        isSignedIn,
        isSigningIn,
        signIn,
        cancelSignIn,
        reopenSignInDapp,
        copySignInUrl,
        signOut,
        changeNetwork,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
