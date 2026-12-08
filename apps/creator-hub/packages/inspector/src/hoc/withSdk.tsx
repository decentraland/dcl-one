import { useSdk } from '../hooks/sdk/useSdk';
import type { SdkContextValue } from '../lib/sdk/context';

export type WithSdkProps = {
  sdk: SdkContextValue;
};

export type WithSdk<P extends object> = P & WithSdkProps;

export function withSdk<P extends object>(
  Component: React.ComponentType<WithSdk<P>>,
): React.FC<Omit<P, 'sdk'>> {
  return ({ ...props }) => {
    const sdk = useSdk();
    return sdk ? (
      <Component
        sdk={sdk}
        {...(props as P)}
      />
    ) : null;
  };
}
