import { replace } from "react-router";
import { mobileSignInFromState } from "@/features/auth/login/magic";
import { mobilePath, mobileSignInFrom } from "@/features/auth/mobile/mobile-flow";

// Older app links use a dedicated callback. Only a mobile Magic return can
// continue to the shared callback, which claims the original tab's nonce.
export function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const params = url.searchParams;
  const mobile = mobileSignInFromState(params.get("state"));
  const requestInfo = mobileSignInFrom(params);
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  if (!requestInfo || mobile === "malformed" ||
      (mobile && requestInfo.authRequestId && mobile.authRequestId !== requestInfo.authRequestId)) {
    // Keep the invalid-id failure on the mobile screen. Never start an unbound flow.
    return replace("/auth/mobile?authRequestId=", { headers });
  }
  if (!mobile || params.has("next") || params.has("authResult")) {
    return replace(mobilePath(mobile ?? requestInfo), { headers });
  }
  return replace("/auth/callback" + url.search, { headers });
}
