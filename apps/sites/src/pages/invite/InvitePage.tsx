import { lazy, Suspense, useEffect, useState } from "react";
import { InviteLanding } from "@dcl/one-ui";
import { docsUrl } from "@web-core/docs";

import SitesLayout from "@/features/components/chrome/SitesLayout";

import { AVATAR_BOX, AVATAR_ZOOM } from "@/features/avatar-box/avatarBox";
import { referralUrl } from "./referral-url";

// @dcl/one-ui has no avatar renderer for the web: the page draws the inviter's avatar into the landing's slot, in the
// Bevy avatar preview iframe the Shop draws with, and loads that stage only in the browser.
const AvatarStage = lazy(() => import("@/features/shop/detail/components/AvatarStage"));

type InvitePageProps = {
  referrerName: string | null;
  referrerAddress: string | null;
};

/** The invite landing without the site navigation, as decentraland.org shows it. */
export function InvitePage({ referrerName, referrerAddress }: InvitePageProps) {
  // The preview runs in the browser only: the server and the first client render leave the slot empty.
  const [client, setClient] = useState(false);
  useEffect(() => setClient(true), []);
  const address = referrerAddress?.toLowerCase() ?? "";
  return (
    <SitesLayout hideNav>
      <InviteLanding
        referrerName={referrerName}
        joinHref={referralUrl(address)}
        faqsHref={docsUrl("player/faqs")}
        avatar={
          client && address ? (
            <div style={AVATAR_BOX} aria-hidden inert>
              <Suspense fallback={null}>
                {/* Where no renderer can draw, the slot stays empty: the landing reads complete without the avatar. */}
                <AvatarStage
                  options={{ urns: [], profile: address, disableBackground: true, hideControls: true, disableLoader: true, zoom: AVATAR_ZOOM }}
                  unityMode="marketplace"
                />
              </Suspense>
            </div>
          ) : null
        }
      />
    </SitesLayout>
  );
}
