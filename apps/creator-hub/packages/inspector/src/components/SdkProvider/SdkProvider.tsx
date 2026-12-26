import React, { Children, useContext, useMemo } from 'react';
import { useSdkContext } from '../../hooks/sdk/useSdkContext';
import type { SdkContextValue } from '../../lib/sdk/context';

/**
 * This is used internally to make the SDK context available easily on the useSdk hook
 */
export const SdkContext = React.createContext<{
  /** What the panels edit: the scene, or the blueprint that is open. */
  sdk: SdkContextValue | null;
  scene: SdkContextValue | null;
  renderer: (ref: React.RefObject<HTMLCanvasElement>) => React.RefObject<HTMLCanvasElement>;
}>({ sdk: null, scene: null, renderer: ref => ref });

export const SdkProvider: React.FC<{ children: React.ReactNode }> = props => {
  const { sdk, renderer } = useSdkContext();
  const value = useMemo(() => ({ sdk, scene: sdk, renderer }), [sdk, renderer]);
  return <SdkContext.Provider value={value}>{Children.only(props.children)}</SdkContext.Provider>;
};

/** Makes everything inside edit something else than the scene. */
export function SdkScope({
  sdk,
  children,
}: React.PropsWithChildren<{ sdk: SdkContextValue | null }>) {
  const context = useContext(SdkContext);
  const value = useMemo(() => ({ ...context, sdk }), [context, sdk]);
  return <SdkContext.Provider value={value}>{children}</SdkContext.Provider>;
}
