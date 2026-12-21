import { hasName, readProfile } from "@/data/lib/catalyst/initial-profile";

// The app and relay handoffs own their onboarding. The caller has already
// confined the destination to this site.
export async function profileTarget(signer: string, target: string): Promise<string> {
  if (/^\/(?:auth|play)(?:[/?#]|$)/.test(target)) return target;
  try {
    if (hasName(await readProfile(signer))) return target;
  } catch {
    // The setup page retries the read before allowing any edits.
  }
  return "/auth/quick-setup?redirectTo=" + encodeURIComponent(target);
}
