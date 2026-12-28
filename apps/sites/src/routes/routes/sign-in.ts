import { replace } from "react-router";
import { signInReferrer } from "@/core/lib/referrer";
import { isNewUserLink } from "@/features/auth/login/options";
import { loginPath, safeRedirectTarget } from "@/features/auth/login/redirect";

// The old web entry points share the normal login and profile decision.
// Forward only the return path and onboarding context, never arbitrary options.
export function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  let target = safeRedirectTarget(url.searchParams.get("redirectTo"), url);
  try {
    const path = decodeURIComponent(new URL(target, url.origin).pathname);
    if (/^\/(?:sign-in|auth\/(?:login|setup|avatar-setup))\/*$/i.test(path)) target = "/";
  } catch {
    target = "/";
  }
  const login = loginPath(target, { referrer: signInReferrer(url.searchParams) });
  return replace(login + (isNewUserLink(url.searchParams) ? "&newUser" : ""), {
    headers: { "Cache-Control": "private, no-store" },
  });
}
