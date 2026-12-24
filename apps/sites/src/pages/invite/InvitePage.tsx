import { lazy, Suspense, useEffect, useState } from "react";
import { InviteLanding } from "@dcl/one-ui";
import { docsUrl } from "@web-core/docs";

import SitesLayout from "@/features/components/chrome/SitesLayout";
import { storeReferrer } from "@/core/lib/referrer";
import { detectPlatform } from "@/features/download/options";

import { AVATAR_BOX, AVATAR_ZOOM } from "@/features/avatar-box/avatarBox";
import { referralUrl } from "./referral-url";

// @dcl/one-ui has no avatar renderer for the web: the page draws the inviter's avatar into the landing's slot, in the
// Bevy avatar preview iframe the Shop draws with, and loads that stage only in the browser.
const AvatarStage = lazy(() => import("@/features/shop/detail/components/AvatarStage"));

type InvitePageProps = {
  referrerName: string | null;
  referrerAddress: string | null;
  directDownload?: boolean;
};

/** The invite landing without the site navigation, as decentraland.org shows it. */
export function InvitePage({
  referrerName,
  referrerAddress,
  directDownload = false,
}: InvitePageProps) {
  // The preview and the mobile UA check run in the browser only: the server and the first client render leave the slot
  // empty, and the server stays cacheable without Vary: User-Agent.
  const [client, setClient] = useState(false);
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    setClient(true);
    setMobile(detectPlatform(navigator.userAgent).kind === "mobile");
  }, []);
  const address = referrerAddress?.toLowerCase() ?? "";
  useEffect(() => {
    if (address) storeReferrer(address, { replace: true });
  }, [address]);
  return (
    <SitesLayout hideNav>
      <InviteLanding
        referrerName={referrerName}
        joinHref={referralUrl(address, { directDownload: directDownload && !mobile })}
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
