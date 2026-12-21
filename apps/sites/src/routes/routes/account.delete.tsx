import { useOutletContext } from "react-router";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { DeleteAccount } from "@/features/account/DeleteAccount";

export function meta() {
  return [{ title: "Delete account | Decentraland" }, { name: "robots", content: "noindex" }];
}

export default function AccountDelete() {
  return <DeleteAccount identity={useOutletContext<AuthIdentity>()} />;
}
