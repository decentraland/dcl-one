import { useContext } from 'react';

import { SdkContext } from '../../components/SdkProvider';

/** The SDK context of the scene, also where `useSdk` gives the one of an open blueprint. */
export const useSceneSdk = () => useContext(SdkContext).scene;
