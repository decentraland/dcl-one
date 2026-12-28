import { data, useOutletContext } from "react-router";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { creditsSettingsEnabled } from "@/data/lib/account/credits-settings-flag.server";
import { CreditsSettings } from "@/features/account/CreditsSettings";

/** The section exists only while its flag is on: off, the address is not found, as any unknown section. */
export async function loader() {
  if (!(await creditsSettingsEnabled())) throw data(null, { status: 404, statusText: "Not Found" });
  return null;
}

export function meta() {
  return [{ title: "Credits Settings | Decentraland" }, { name: "robots", content: "noindex" }];
}

export default function AccountCredits() {
  return <CreditsSettings identity={useOutletContext<AuthIdentity>()} />;
}
