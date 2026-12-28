import { useOutletContext } from "react-router";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { SecuritySettings } from "@/features/account/SecuritySettings";

export function meta() {
  return [{ title: "Security | Decentraland" }, { name: "robots", content: "noindex" }];
}

export default function AccountSecurity() {
  return <SecuritySettings identity={useOutletContext<AuthIdentity>()} />;
}
