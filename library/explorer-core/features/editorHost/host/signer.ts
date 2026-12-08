// Loaded by host.ts on the first signature, so the HUD and Create chunks skip this code and its curve library.

import { localSigner, signDeployment, signFetch } from './sign'

export interface Signer {
  signFetch: typeof signFetch
  signDeployment: typeof signDeployment
  localSigner: typeof localSigner
}

type HookWindow = Window & { __dclEditorSigner?: (signer: Signer) => void }

;(window as HookWindow).__dclEditorSigner?.({ signFetch, signDeployment, localSigner })
