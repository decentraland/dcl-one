// from: shop@2d3bf62:app/src/components/CollectionCreatorCard/CollectionCreatorCard.tsx,
//       app/src/components/CopyButton/CopyButton.tsx, app/src/assets/icons/copy.svg

import { shortAddress } from "@shop/model/address";
import { Button, CopyFeedback, ShopGlyph as Icon } from "@dcl/one-ui";
import { useProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

const VIEW_PROFILE = "View profile";

export default function CreatorCard({ address }: { address?: string | null }) {
  const profile = useProfile(address);
  if (!address) return null;
  const name = profile?.name || shortAddress(address);
  const bg = getAvatarBackgroundColor(getDisplayName(profile?.name, profile?.claimed, address));
  return (
    <div className="shop-ccard" data-testid="creator-card">
      {profile?.picture ? (
        <img className="shop-ccard__ava" src={profile.picture} alt="" loading="eager" style={{ backgroundColor: bg }} />
      ) : (
        <span className="shop-ccard__ava" aria-hidden style={{ backgroundColor: bg }} />
      )}
      <h2 className="shop-ccard__name" title={name}>
        {name}
      </h2>
      <CopyFeedback key={address} value={address} showTooltip={false}>
        {(copy, state) => (
          <Button
            variant="text"
            size="sm"
            labelStyle="plain"
            endIcon={<Icon name={state === "copied" ? "check" : state === "failed" ? "warning-fill" : "copy"} size={16} />}
            aria-label={state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy the account" : "Copy account"}
            data-testid="creator-card-copy"
            onClick={copy}
          >
            {shortAddress(address)}
          </Button>
        )}
      </CopyFeedback>
      <a className="shop-ccard__view" data-testid="creator-card-view" href={`/profile/${address}`} target="_blank" rel="noopener noreferrer">
        {VIEW_PROFILE}
      </a>
    </div>
  );
}
