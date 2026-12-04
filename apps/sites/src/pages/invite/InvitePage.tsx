import { lazy, Suspense, useEffect, useState } from "react";
import { InviteLanding } from "@dcl/one-ui";
import { docsUrl } from "@web-core/docs";

import SitesLayout from "@/features/components/chrome/SitesLayout";

import { referralUrl } from "./referral-url";

// @dcl/one-ui has no avatar renderer for the web: the page draws the inviter's avatar into the landing's slot, in the
// Bevy avatar preview iframe the Shop draws with, and loads that stage only in the browser.
const AvatarStage = lazy(() => import("@/features/shop/detail/components/AvatarStage"));

// The Bevy preview's default view frames the avatar about a fifth larger than the slot has always shown it; zoom 24 pulls
// the camera back to the size and place the slot held.
const AVATAR_ZOOM = 24;
// The preview fills the slot and takes no input: the landing shows the avatar and does not let it be turned or zoomed.
const AVATAR_BOX = { position: "relative", width: "100%", height: "100%", pointerEvents: "none" } as const;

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
            <div style={AVATAR_BOX}>
              <Suspense fallback={null}>
                {/* Where no renderer can draw, the slot stays empty: the landing reads complete without the avatar. */}
                <AvatarStage
                  options={{ urns: [], profile: address, disableBackground: true, hideControls: true, zoom: AVATAR_ZOOM }}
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
