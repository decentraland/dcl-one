import { lazy, Suspense, useEffect, useState } from "react";
import { InviteLanding } from "@dcl/one-ui";
import { docsUrl } from "@web-core/docs";

import SitesLayout from "@/features/components/chrome/SitesLayout";

import { storeReferrer } from "@/core/lib/referrer";

import { referralUrl } from "./referral-url";

// @dcl/one-ui has no avatar renderer for the web: the page draws the inviter's avatar into the landing's slot.
const WearablePreview = lazy(() => import("@/features/wearable-preview/WearablePreview"));

type InvitePageProps = {
  referrerName: string | null;
  referrerAddress: string | null;
  /** The `dapps-invite-direct-download` rollout: the invite keeps its referrer for the tab's download. */
  inviteDirectDownload?: boolean;
  /** That rollout on a desktop visit: the button goes straight to the download instead of the sign-in. */
  directDownload?: boolean;
};

/** The invite landing without the site navigation, as decentraland.org shows it. */
export function InvitePage({ referrerName, referrerAddress, inviteDirectDownload = false, directDownload = false }: InvitePageProps) {
  // The renderer runs in the browser only: the server and the first client render leave the slot empty.
  const [client, setClient] = useState(false);
  useEffect(() => setClient(true), []);
  const address = referrerAddress?.toLowerCase() ?? "";
  // Under the rollout the tab keeps the inviter for its download even if the query loses it; without it, an earlier
  // invite's referrer is cleared so it cannot follow this visit.
  useEffect(() => storeReferrer(inviteDirectDownload ? address : null), [address, inviteDirectDownload]);
  return (
    <SitesLayout hideNav>
      <InviteLanding
        referrerName={referrerName}
        joinHref={referralUrl(address, { directDownload })}
        faqsHref={docsUrl("player/faqs")}
        avatar={
          client && address ? (
            <Suspense fallback={null}>
              <WearablePreview profile={address} controls={false} />
            </Suspense>
          ) : null
        }
      />
    </SitesLayout>
  );
}
