import type { AuthIdentity } from "@/data/lib/auth/types";
import { hasName, readProfile } from "@/data/lib/catalyst/initial-profile";
import { attributeInvitedSignIn, completeReferralSignup } from "@/data/lib/catalyst/social/referrals";

// The caller has already confined the destination to this site.
export async function profileTarget(
  identity: AuthIdentity,
  target: string,
  { inviter, signal }: { inviter?: string | null; signal?: AbortSignal } = {},
): Promise<string> {
  // Attribution only succeeds after an empty active-profile read. Reuse that
  // result for routing. Setup still reads independently before offering edits.
  const invited = inviter && await attributeInvitedSignIn(identity, inviter, { signal });
  if (signal?.aborted || /^\/(?:auth|play)(?:[/?#]|$)/.test(target)) return target;
  try {
    if (!invited && hasName(await readProfile(identity.signer, signal))) {
      await completeReferralSignup(identity, signal);
      return target;
    }
  } catch {
    // A read outage must not block sign-in or be treated as permission to create a profile.
    return target;
  }
  return "/auth/quick-setup?redirectTo=" + encodeURIComponent(target);
}
