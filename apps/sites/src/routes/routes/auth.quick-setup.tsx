import { useSearchParams } from "react-router";
import QuickSetup from "@/features/auth/setup/QuickSetup";
import { safeRedirectTarget } from "@/features/auth/login/redirect";

export function meta() {
  return [{ title: "Create your profile | Decentraland" }];
}

export default function QuickSetupRoute() {
  const [params] = useSearchParams();
  const target = typeof window === "undefined" ? "/" : safeRedirectTarget(params.get("redirectTo"), new URL(window.location.href));
  return <QuickSetup target={/^\/auth(?:[/?#]|$)/.test(target) ? "/" : target} />;
}
