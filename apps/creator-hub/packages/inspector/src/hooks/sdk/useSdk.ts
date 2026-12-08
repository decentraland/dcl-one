import React from 'react';
import { SdkContext } from '../../components/SdkProvider';
import type { SdkContextValue } from '../../lib/sdk/context';

/**
 * The SDK context, possibly uninitialized; with a callback, runs it once the context is available.
 */
export const useSdk = (
  cb?: (sdk: SdkContextValue) => (() => void) | void,
  deps: React.DependencyList = [],
) => {
  const { sdk } = React.useContext(SdkContext);
  React.useEffect(() => {
    let unsubscribe: (() => void) | void;
    if (sdk && cb) {
      unsubscribe = cb(sdk);
    }
    return () => {
      if (unsubscribe && typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [sdk, ...deps]);
  return sdk;
};
